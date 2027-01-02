import assert from 'node:assert/strict'
import test from 'node:test'
import createSettingsDraft from '../client-src/settings-draft.js'

const roles = ['explorer', 'oracle', 'designer', 'fixer', 'observer', 'librarian']
const strategies = ['conservative', 'balanced', 'aggressive']
const seats = ['alpha', 'beta', 'gamma', 'delta', 'epsilon']
const { backup, restore, completeScheme, draftOf, projectionIssue, updateDraft, setMemberPermissions, operations } =
  createSettingsDraft({ roles, strategies, seats, defaultAdmissionWaitMs: 30000 })

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  return value
}

test('backups round-trip unsaved presets and restore through the ordinary draft/save path', () => {
  const stored = { activeScheme: 'old', schemes: [{ id: 'default' }, { id: 'old' }] }
  const base = freeze(draftOf(stored))
  const draft = freeze(draftOf({ enabled: false, activeScheme: 'new', externalToolPolicies: { docs: 'read-only' },
    schemes: [{ id: 'default' }, { id: 'new', name: 'New', future: { preserve: true },
      specialists: { fixer: { externalTools: [], model: { provider: 'p', model: 'm', temperature: 0 },
        fallbacks: [{ provider: 'p', model: 'm2', temperature: null }] } },
      memberPermissions: { fixer: { allow: ['read'], deny: [] } },
      council: { seats: { alpha: { externalTools: ['docs'] } }, synthesizer: { externalTools: [] } },
    }] }))
  const file = JSON.parse(JSON.stringify(backup(draft)))
  assert.deepEqual(file, { format: 'dsh-auto-slim-settings', version: 1, config: draft })
  const restored = restore(freeze(file))
  assert.deepEqual(restored, draft)
  assert.notEqual(restored.schemes[1], file.config.schemes[1])
  assert.notEqual(restored.externalToolPolicies, file.config.externalToolPolicies)
  const edit = updateDraft(base, base, new Set(), Object.entries(restored).map(([field, value]) => [[field], value]))
  const saved = operations(base, edit.value, edit.dirty, stored)
  assert.deepEqual(saved.map(op => op.path[0]), ['enabled', 'activeScheme', 'schemes', 'externalToolPolicies'])
  assert.deepEqual(saved[2].value, draft.schemes)
  assert.deepEqual(saved[3].value, { docs: 'read-only' })
  assert.deepEqual(restore(backup({ activeScheme: 'default', schemes: [{ id: 'default' }] })), draftOf({ schemes: [{ id: 'default' }] }))
})

test('missing main effort defaults to host-follow in drafts, new presets and backups', () => {
  for (const raw of [{}, { schemes: [] }, { schemes: [{ id: 'default' }] }, { schemes: [{ id: 'legacy', name: 'Legacy' }] }]) {
    const draft = draftOf(freeze(raw))
    assert.equal(draft.schemes.find(scheme => scheme.id === 'default').mainEffort, 'follow')
  }
  assert.equal(completeScheme({ id: 'preset-1', name: 'New' }).mainEffort, 'follow')
  assert.equal(restore(backup({ activeScheme: 'default', schemes: [{ id: 'default' }] })).schemes[0].mainEffort, 'follow')
})

test('explicit main effort choices survive drafts, copies and unrelated saves', () => {
  const stored = freeze({ activeScheme: 'chosen', schemes: [
    { id: 'default' },
    { id: 'chosen', mainEffort: 'dynamic' },
    { id: 'model-default', mainEffort: 'default' },
    { id: 'native-auto', mainEffort: 'auto' },
    { id: 'manual', mainEffort: 'high' },
  ] })
  const base = freeze(draftOf(stored))
  assert.deepEqual(base.schemes.map(scheme => scheme.mainEffort), ['follow', 'dynamic', 'default', 'auto', 'high'])
  assert.deepEqual(operations(base, base, new Set(), stored), [])
  assert.equal(completeScheme(base.schemes[1]).mainEffort, 'dynamic')
  assert.equal(draftOf({ mainEffort: 'dynamic', schemes: [{ id: 'default' }] }).schemes[0].mainEffort, 'dynamic')
  const edit = updateDraft(base, base, new Set(), [[['schemes', 0, 'name'], 'Renamed']])
  const saved = operations(base, edit.value, edit.dirty, stored)
  assert.deepEqual(saved.map(op => op.path), [['schemes']])
  assert.equal(saved[0].value[0].name, 'Renamed')
  assert.deepEqual(saved[0].value.map(scheme => scheme.mainEffort), ['follow', 'dynamic', 'default', 'auto', 'high'])
})

test('restore rejects an invalid envelope, reference or field in any preset before replacing the draft', () => {
  const current = freeze(draftOf({ schemes: [{ id: 'default' }, { id: 'other' }] }))
  const file = backup(current)
  for (const bad of [null, [], current, { ...file, version: '1' }, { ...file, version: 2 }, { ...file, format: 'other' },
    backup(null), backup([]), backup({}), backup({ ...current, schemes: {} }), backup({ ...current, schemes: [] }),
    backup({ ...current, enabled: 1 }), backup({ ...current, activeScheme: 'missing' }),
    backup({ ...current, externalToolPolicies: {} }), backup({ ...current, externalToolPolicies: [1] }),
    backup({ ...current, externalToolPolicies: [' __proto__ '] })]) assert.throws(() => restore(bad), TypeError)
  for (const fields of [
    { id: 'default' }, { id: '  ' }, { name: null }, { specialistsFirst: 1 }, { delegationStrategy: 'bad' },
    { mainEffort: {} }, { slimAutoRead: null }, { slimAutoReadMaxRequests: 9 }, { slimAutoReadMaxReadLines: 1.1 },
    { slimAutoReadMaxOutputBytes: 1023 }, { auto: { timeoutMs: 99 } }, { auto: { mode: 'bad' } },
    { auto: { judgeModel: 'p/' } }, { auto: { judgeModel: { provider: 'p', model: 'm', temperature: 2.1 } } },
    { specialists: [] }, { specialists: { oracle: { enabled: 0 } } }, { specialists: { fixer: { externalTools: [false] } } },
    { specialists: { fixer: { fallbacks: [{ provider: 'p' }] } } }, { specialists: { fixer: { fallbacks: [1, 2, 3, 4] } } },
    { council: { useMain: 1 } }, { council: { admissionWaitMs: 0 } }, { council: { maxWaitMinutes: 100000 } },
    { council: { seats: { alpha: { enabled: false }, beta: { enabled: false } } } },
    { council: { seats: { epsilon: { externalTools: 'none' } } } }, { council: { synthesizer: { externalTools: [null] } } },
    { council: { synthesizer: { prompt: 'x'.repeat(8001) } } }, { council: { synthesizer: false } },
    { memberPermissions: { fixer: ['run_code'] } }, { future: { nested: [{ __jsExpr: 'bad' }] } },
    { future: JSON.parse('{"__proto__":{}}') }, { future: { constructor: {} } }, { future: { prototype: {} } },
  ]) {
    const bad = backup({ ...current, schemes: [current.schemes[0], { id: 'other', ...fields }] })
    assert.throws(() => restore(freeze(bad)), TypeError, JSON.stringify(fields))
  }
  assert.deepEqual(restore(file), current)
})

test('legacy tool scopes default to all and council scope edits clean IDs without losing extensions', () => {
  const stored = freeze({ schemes: [{ id: 'default', specialists: { fixer: { externalTools: 1 } }, council: {
    seats: { alpha: { externalTools: [null], future: true }, beta: { externalTools: [] } },
    synthesizer: { externalTools: 'bad', extra: true },
  } }] })
  assert.equal(projectionIssue(stored), undefined)
  const base = freeze(draftOf(stored))
  const { council, specialists } = base.schemes[0]
  assert.equal(specialists.fixer.externalTools, 'all')
  assert.deepEqual(seats.map(id => council.seats[id].externalTools), ['all', [], 'all', 'all', 'all'])
  assert.equal(council.synthesizer.externalTools, 'all')
  const edit = updateDraft(base, base, new Set(), [
    [['schemes', 0, 'council', 'seats', 'alpha', 'externalTools'], [' docs ', '', 'docs', 'unknown']],
    [['schemes', 0, 'council', 'synthesizer', 'externalTools'], ['  ', ' smart ', 'smart']],
  ])
  const saved = operations(base, freeze(edit.value), edit.dirty, stored)[0].value[0]
  assert.equal(saved.specialists.fixer.externalTools, 'all')
  assert.deepEqual(saved.council.seats.alpha, { ...council.seats.alpha, externalTools: ['docs', 'unknown'] })
  assert.deepEqual(saved.council.seats.beta.externalTools, [])
  assert.deepEqual(saved.council.synthesizer, { ...council.synthesizer, externalTools: ['smart'] })
})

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

test('group edits preserve minimum vs inheritance across preset switches, cloning, saving and reset', () => {
  const source = freeze({ schemes: [{ id: 'default' }, { id: 'b', memberPermissions: { librarian: ['platform_search'] } }] })
  const base = freeze(draftOf(source))
  const copy = completeScheme({ ...base.schemes[1], id: 'copy' })
  assert.notEqual(copy.memberPermissions.librarian, base.schemes[1].memberPermissions.librarian)
  const ids = ['mcp__docs__lookup', 'plugin:acme.docs#lookup', 'mcp__docs__lookup']
  const edit = updateDraft(base, base, new Set(), [
    [['schemes', 0], s => setMemberPermissions(s, 'fixer', [])],
    [['activeScheme'], 'b'],
    [['schemes', 1], s => setMemberPermissions(s, 'readOnly', ids)],
    [['schemes', 1], s => setMemberPermissions(s, 'designer', ['lookup'])],
    [['schemes', 1], s => setMemberPermissions(s, 'librarian', [])],
    [['activeScheme'], 'default'],
  ])
  ids.length = 0
  assert.equal(Object.hasOwn(base.schemes[0], 'memberPermissions'), false)
  assert.deepEqual([...edit.dirty], ['schemes'])
  const saved = operations(base, edit.value, edit.dirty, source)[0].value
  const loaded = freeze(draftOf({ schemes: saved }))
  assert.deepEqual(loaded.schemes[0].memberPermissions, { fixer: { allow: [], deny: [] } })
  assert.deepEqual(loaded.schemes[1].memberPermissions, {
    librarian: { allow: [], deny: [] },
    readOnly: { allow: ['mcp__docs__lookup', 'plugin:acme.docs#lookup'], deny: [] },
    designer: { allow: ['lookup'], deny: [] },
  })
  const reset = updateDraft(loaded, loaded, new Set(), [
    [['schemes', 0], s => setMemberPermissions(s, 'fixer', undefined)],
    [['schemes', 1], s => setMemberPermissions(s, 'readOnly', undefined)],
  ])
  const restored = operations(loaded, reset.value, reset.dirty, { schemes: saved })[0].value
  assert.equal(Object.hasOwn(restored[0], 'memberPermissions'), false)
  assert.deepEqual(restored[1].memberPermissions, {
    librarian: { allow: [], deny: [] },
    designer: { allow: ['lookup'], deny: [] },
  })
  assert.deepEqual(loaded.schemes[0].memberPermissions, { fixer: { allow: [], deny: [] } })
})

test('unrelated edits preserve omitted and customized permissions, including during migration', () => {
  const source = { schemes: [{ id: 'default' }, { id: 'b', memberPermissions: { fixer: [], librarian: ['lookup'] } }] }
  const base = freeze(draftOf(source))
  const edit = updateDraft(base, base, new Set(), [[['enabled'], false]])
  const saved = operations(base, edit.value, edit.dirty, source)[1].value
  assert.equal(Object.hasOwn(saved[0], 'memberPermissions'), false)
  assert.deepEqual(saved[1].memberPermissions, {
    fixer: { allow: [], deny: [] },
    librarian: { allow: ['lookup'], deny: [] },
  })
  const replayed = operations(base, edit.value, edit.dirty, base)
  assert.deepEqual(replayed.map(op => op.path), [['enabled'], ['schemes']])
  assert.deepEqual(replayed[1].value[1].memberPermissions, saved[1].memberPermissions)
  const reverted = updateDraft(base, base, new Set(), [
    [['schemes', 0], s => setMemberPermissions(s, 'designer', [])],
    [['schemes', 0], s => setMemberPermissions(s, 'designer', undefined)],
  ])
  assert.equal(reverted.value, base)
  assert.equal(reverted.dirty.size, 0)
})

test('undefined permissions stay unconfigured through drafts, edits and saves', () => {
  const source = freeze({ schemes: [
    { id: 'default', memberPermissions: undefined },
    { id: 'mixed', memberPermissions: { fixer: undefined, designer: [] } },
  ] })
  const base = freeze(draftOf(source))
  assert.equal(Object.hasOwn(base.schemes[0], 'memberPermissions'), false)
  assert.deepEqual(base.schemes[1].memberPermissions, { designer: [] })
  assert.deepEqual(operations(base, base, new Set(), source), [])
  const edit = updateDraft(base, base, new Set(), [[['enabled'], false]])
  const schemes = operations(base, edit.value, edit.dirty, source)
    .find(op => op.path[0] === 'schemes').value
  assert.equal(Object.hasOwn(schemes.find(s => s.id === 'default'), 'memberPermissions'), false)
  assert.deepEqual(schemes.find(s => s.id === 'mixed').memberPermissions, {
    designer: { allow: [], deny: [] },
  })
  const direct = { ...base, schemes: [{ ...base.schemes[0], memberPermissions: undefined }] }
  const savedDirect = operations(base, direct, new Set(['schemes']), source)[0].value[0]
  assert.equal(Object.hasOwn(savedDirect, 'memberPermissions'), false)
  const grouped = { ...base, schemes: [base.schemes[0], {
    ...base.schemes[1], memberPermissions: { fixer: undefined, designer: [] },
  }] }
  assert.deepEqual(operations(base, grouped, new Set(['schemes']), source)[0].value[1].memberPermissions, {
    designer: { allow: [], deny: [] },
  })
  const sparse = setMemberPermissions({ id: 'sparse', memberPermissions: { fixer: undefined } }, 'designer', ['git'])
  assert.deepEqual(sparse.memberPermissions, { designer: { allow: ['git'], deny: [] } })
})

test('invalid permissions fail closed in inactive stored, projected and draft presets even for unrelated saves', () => {
  const base = freeze(draftOf({ schemes: [{ id: 'default' }, { id: 'b' }] }))
  const enabled = new Set(['enabled'])
  for (const memberPermissions of [null, [], { other: [] }, { fixer: null }, { fixer: 'lookup' },
    { fixer: [' git'] }, { designer: ['plugin:a#b#c'] }, { librarian: ['constructor'] },
    { readOnly: ['run_code'] }, { readOnly: ['plugin:p#slim_auto_read'] }]) {
    const bad = { ...base, schemes: [base.schemes[0], { ...base.schemes[1], memberPermissions }] }
    assert.equal(projectionIssue(base, { user: bad }), 'unsafeSchemes')
    assert.equal(projectionIssue(bad, { user: base }), 'unsafeSchemes')
    assert.throws(() => draftOf(bad), TypeError)
    assert.throws(() => operations(base, base, enabled, base, { user: bad }), /unsafeSchemes/)
    assert.throws(() => operations(base, bad, enabled, base), TypeError)
    assert.throws(() => operations(base, bad, new Set(['schemes']), base), TypeError)
    assert.throws(() => setMemberPermissions(bad.schemes[1], 'fixer', undefined), TypeError)
  }
  assert.throws(() => setMemberPermissions(base.schemes[0], '__proto__', undefined), TypeError)
  assert.throws(() => setMemberPermissions(base.schemes[0], 'readOnly', ['bad id']), TypeError)
  assert.throws(() => setMemberPermissions(base.schemes[0], 'designer', 'git'), TypeError)
})

test('setMemberPermissions drops forced-denied ids while keeping empty groups and removal', () => {
  const scheme = { id: 'default' }
  const next = setMemberPermissions(scheme, 'fixer', [
    'git', 'send_message', 'orchestrator', 'git', 'present', 'create_goal', 'todo_write',
    'plugin:vendor#send_message', 'plugin:vendor#ok', 'slim_auto_delegate',
  ])
  assert.deepEqual(next.memberPermissions, { fixer: { allow: ['git', 'plugin:vendor#ok'], deny: [] } })
  assert.equal(Object.hasOwn(scheme, 'memberPermissions'), false)
  const empty = setMemberPermissions({ memberPermissions: { fixer: ['git'] } }, 'readOnly',
    ['send_message', 'orchestrator', 'plugin:vendor#todo_write'])
  assert.deepEqual(empty.memberPermissions, {
    fixer: ['git'], readOnly: { allow: [], deny: [] },
  })
  const removed = setMemberPermissions(empty, 'readOnly', undefined)
  assert.deepEqual(removed.memberPermissions, { fixer: ['git'] })
  assert.equal(Object.hasOwn(setMemberPermissions(removed, 'fixer', undefined), 'memberPermissions'), false)
})

test('saving an unrelated edit strips forced-denied ids from existing permissions without extra fields', () => {
  const source = { schemes: [
    { id: 'default', memberPermissions: {
      readOnly: ['lookup', 'send_message', 'orchestrator', 'plugin:vendor#send_message'],
      fixer: ['git', 'present', 'todo_write', 'slim_auto_delegate'],
    } },
    { id: 'b', memberPermissions: { designer: ['send_message', 'plugin:vendor#slim_auto_council'], librarian: [] } },
  ] }
  const base = freeze(draftOf(source))
  assert.deepEqual(operations(base, base, new Set(), source), [])
  const edit = updateDraft(base, base, new Set(), [[['enabled'], false]])
  assert.deepEqual([...edit.dirty], ['enabled'])
  const saved = operations(base, edit.value, edit.dirty, source)
  assert.deepEqual(saved.map(op => [op.op, ...op.path]), [['set', 'enabled'], ['set', 'schemes']])
  const savedSchemes = saved.find(op => op.path[0] === 'schemes').value
  assert.deepEqual(savedSchemes.map(scheme => scheme.memberPermissions), [
    { readOnly: { allow: ['lookup'], deny: [] }, fixer: { allow: ['git'], deny: [] } },
    { designer: { allow: [], deny: [] }, librarian: { allow: [], deny: [] } },
  ])
  const cleanedBase = freeze(draftOf({ schemes: savedSchemes }))
  const enabled = updateDraft(cleanedBase, cleanedBase, new Set(), [[['enabled'], false]])
  assert.deepEqual(operations(cleanedBase, enabled.value, enabled.dirty, { schemes: savedSchemes }), [
    { op: 'set', path: ['enabled'], value: false },
  ])
})

test('setMemberPermissions writes allow/deny objects, preserves old deny and clears selected ids from deny', () => {
  const legacy = { id: 'default', memberPermissions: { fixer: ['git', 'web_search'] } }
  const upgraded = setMemberPermissions(legacy, 'fixer', ['lookup', 'send_message', 'lookup'])
  assert.deepEqual(upgraded.memberPermissions, { fixer: { allow: ['lookup'], deny: [] } })

  const object = { id: 'default', memberPermissions: { fixer: {
    allow: ['git', 'web_search'], deny: ['git', 'web_search', 'lookup', 'send_message'],
  } } }
  const edited = setMemberPermissions(object, 'fixer', ['git', 'lookup', 'send_message'])
  assert.deepEqual(edited.memberPermissions, {
    fixer: { allow: ['git', 'lookup'], deny: ['web_search', 'send_message'] },
  })
  assert.deepEqual(object.memberPermissions.fixer.deny, ['git', 'web_search', 'lookup', 'send_message'])
  const emptied = setMemberPermissions(object, 'fixer', [])
  assert.deepEqual(emptied.memberPermissions, {
    fixer: { allow: [], deny: ['git', 'web_search', 'lookup', 'send_message'] },
  })
})

test('unrelated saves migrate memberPermissions to allow/deny objects while preserving deny and untouched references', () => {
  const source = { schemes: [
    { id: 'default', memberPermissions: {
      readOnly: ['lookup', 'send_message', 'slim_auto_delegate'],
      fixer: { allow: ['git', 'present'], deny: ['web_search', 'send_message'] },
      designer: {},
    } },
  ] }
  const base = freeze(draftOf(source))
  assert.deepEqual(operations(base, base, new Set(), source), [])
  const edit = updateDraft(base, base, new Set(), [[['enabled'], false]])
  const saved = operations(base, edit.value, edit.dirty, source)
  assert.deepEqual(saved.map(op => [op.op, ...op.path]), [['set', 'enabled'], ['set', 'schemes']])
  const savedSchemes = saved.find(op => op.path[0] === 'schemes').value
  assert.deepEqual(savedSchemes[0].memberPermissions, {
    readOnly: { allow: ['lookup'], deny: [] },
    fixer: { allow: ['git'], deny: ['web_search', 'send_message'] },
    designer: { allow: [], deny: [] },
  })

  const cleanedBase = freeze(draftOf({ schemes: savedSchemes }))
  assert.deepEqual(operations(cleanedBase, cleanedBase, new Set(), { schemes: savedSchemes }), [])
  const enabled = updateDraft(cleanedBase, cleanedBase, new Set(), [[['enabled'], false]])
  assert.deepEqual(operations(cleanedBase, enabled.value, enabled.dirty, { schemes: savedSchemes }), [
    { op: 'set', path: ['enabled'], value: false },
  ])

  const normalized = { schemes: [{ id: 'default', memberPermissions: { fixer: { allow: ['git'], deny: ['lookup'] } } }] }
  const normalizedBase = freeze(draftOf(normalized))
  const renamed = updateDraft(normalizedBase, normalizedBase, new Set(), [[['schemes', 0, 'name'], 'Renamed']])
  const renamedSchemes = operations(normalizedBase, renamed.value, renamed.dirty, normalized)[0].value
  assert.equal(renamedSchemes[0].memberPermissions, renamed.value.schemes[0].memberPermissions)
  assert.equal(renamedSchemes[0].memberPermissions.fixer, renamed.value.schemes[0].memberPermissions.fixer)
})
