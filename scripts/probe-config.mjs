import assert from 'node:assert/strict'
import createSettingsDraft from '../client-src/settings-draft.js'
import { AGENT_IDS, DELEGATION_STRATEGIES, DEFAULT_ADMISSION_WAIT_MS, activeSchemeOf } from '../lib/normalize-config.js'

// Projected top-level fields are read-only compatibility values, not settings to edit.
export function withActiveSettings(snapshot, changes) {
  const config = structuredClone(snapshot)
  Object.assign(activeSchemeOf(config), changes)
  return config
}

const HOST_VERSION = '0.3.0-rc.4'
const ENTRY_ID = 'auto-slim'
const ACTIVE = 2
const INVALID_STRATEGY = 'smoke-invalid-strategy'
const TOOL_NAME = 'slim_auto_read'
function deepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return true
  if (seen.has(value)) return true
  seen.add(value)
  return Object.isFrozen(value) && Object.values(value).every(child => deepFrozen(child, seen))
}
function assertSnapshot(snapshot, strategy) {
  assert.equal(snapshot.delegationStrategy, strategy)
  assert.ok(deepFrozen(snapshot), `${strategy} snapshot is not deeply frozen`)
  return snapshot
}
function readSettingsState(ctx, entry) {
  const descriptor = ctx.settings.describe().find(candidate => candidate.ns === ENTRY_ID)
  assert.ok(descriptor, `settings descriptor ${ENTRY_ID} not found`)
  const value = descriptor.value
  assert.ok(value !== null && typeof value === 'object', `settings values for ${ENTRY_ID} not found`)
  return { descriptor, value, tool: entry.fiber.ctx.tools.get(TOOL_NAME) }
}
function settingsFacts(state) {
  return { enabled: state.value.enabled, slimAutoRead: state.value.slimAutoRead, tool: state.tool !== undefined }
}

// Runs last, in the smoke profile only. Read the same redacted form the Web client receives.
export async function probePresets(ctx, restarted) {
  const getEntry = () => [...ctx.loader.entries()].find(row => row.options.id === ENTRY_ID)
  let loadedFiber
  const { draftOf, updateDraft, operations } = createSettingsDraft({
    roles: AGENT_IDS, strategies: DELEGATION_STRATEGIES, defaultAdmissionWaitMs: DEFAULT_ADMISSION_WAIT_MS,
    seats: ['alpha', 'beta', 'gamma', 'delta', 'epsilon'],
  })
  const form = () => ctx.settings.describe({ redactSecrets: true }).find(row => row.ns === ENTRY_ID)
  const set = (key, value) => ({ op: 'set', path: [key], value })
  const check = id => {
    const snapshot = form()
    const draft = draftOf(snapshot.value, snapshot)
    const entry = getEntry()
    loadedFiber ??= entry.fiber.uid
    assert.equal(entry.fiber.uid, loadedFiber, `preset switch to ${id} remounted the plugin`)
    const config = entry.moduleNamespace.getConfigStore(entry.fiber.ctx).current()
    assert.equal(config.activeScheme, id)
    assert.equal(draft.activeScheme, id)
    for (const schemes of [draft.schemes, config.schemes]) {
      const a = schemes.find(s => s.id === 'a'), b = schemes.find(s => s.id === 'b')
      assert.deepEqual([a.auto.mode, a.auto.trigger, a.slimAutoReadMaxRequests, a.slimAutoRead], ['model', 'adaptive', 7, true])
      assert.deepEqual([b.auto.mode, b.auto.trigger, b.slimAutoReadMaxRequests, b.slimAutoRead], ['local', 'adaptive', 7, false])
      assert.deepEqual(b.council.seats.alpha.model, { provider: 'second', model: 'new' })
      assert.equal(b.council.seats.alpha.prompt, 'carry')
    }
    assert.equal(config.auto.mode, id === 'a' ? 'model' : 'local')
    assert.equal(config.slimAutoReadMaxRequests, 7)
    assert.equal(Boolean(entry.fiber.ctx.tools.get(TOOL_NAME)), id === 'a')
    return { snapshot, draft }
  }
  if (!restarted) {
    await ctx.settings.mutate(ENTRY_ID, [
      set('activeScheme', 'a'), set('slimAutoReadMaxRequests', 7), set('auto', { mode: 'model' }),
      set('council', { seats: { alpha: { model: { provider: 'first', model: 'old', temperature: 0 }, prompt: 'carry' } } }),
      set('schemes', [
        { id: 'a', name: 'A', specialists: {}, extension: ['preserve'] },
        { id: 'b', name: 'B', auto: { mode: 'local' }, slimAutoRead: false,
          council: { seats: { alpha: { model: { provider: 'second', model: 'new' } } } } },
      ]),
    ], form().revision)
    const { snapshot, draft } = check('a')
    assert.deepEqual(operations(draft, draft, new Set(), snapshot.value, snapshot), [])
    const { value, dirty } = updateDraft(draft, draft, new Set(), [[['activeScheme'], 'b']])
    const ops = operations(draft, value, dirty, snapshot.value, snapshot)
    assert.deepEqual(ops.map(op => op.path), [['activeScheme'], ['schemes']])
    await ctx.settings.mutate(ENTRY_ID, ops, snapshot.revision)
    check('b')
    await ctx.settings.mutate(ENTRY_ID, ['slimAutoReadMaxRequests', 'auto', 'council'].map(field => ({ op: 'unset', path: [field] })), form().revision)
  }
  const { snapshot, draft } = check('b')
  assert.equal(snapshot.value.slimAutoReadMaxRequests, 4)
  assert.deepEqual(snapshot.user.schemes.find(s => s.id === 'a').extension, ['preserve'])
  if (restarted) {
    const { value, dirty } = updateDraft(draft, draft, new Set(), [[['activeScheme'], 'a']])
    const ops = operations(draft, value, dirty, snapshot.value, snapshot)
    assert.deepEqual(ops, [set('activeScheme', 'a')])
    await ctx.settings.mutate(ENTRY_ID, ops, snapshot.revision)
    check('a')
  }
  return { pass: true, restarted }
}

export async function probeConfig(ctx, hostRequire) {
  const report = { pass: false, initial: null, aggressive: null, invalid: null, restore: null, settings: null }
  let entry
  let unsubscribe
  let changed = false
  let initialStrategy = 'balanced'
  let assertNoRemount
  let settingsInitial
  let settingsDirty = false
  try {
    assert.equal(hostRequire('@deepseek-ai/dsh/package.json').version, HOST_VERSION, 'host version mismatch')
    entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === ENTRY_ID)
    assert.ok(entry, `entry ${ENTRY_ID} not found`)
    const fiber = entry.fiber
    assert.ok(fiber && fiber.state === ACTIVE, `entry ${ENTRY_ID} fiber is not ACTIVE`)
    const getConfigStore = entry.moduleNamespace?.getConfigStore
    assert.equal(typeof getConfigStore, 'function', 'entry module does not export getConfigStore')
    const store = getConfigStore(fiber.ctx)
    if (store === undefined) {
      throw new Error(getConfigStore(entry.ctx) !== undefined
        ? 'store is keyed by entry.ctx instead of entry.fiber.ctx'
        : 'store not found for entry.fiber.ctx or entry.ctx')
    }
    const notices = []
    unsubscribe = store.subscribe((snapshot, revision) => { notices.push({ snapshot, revision }) })
    const fiberUid = fiber.uid
    assertNoRemount = () => {
      assert.ok(entry.fiber === fiber && entry.fiber?.uid === fiberUid, 'loader update remounted the plugin')
      assert.ok(getConfigStore(entry.fiber?.ctx) === store, 'loader update replaced the store')
    }
    const assertState = (revision, count) => {
      assert.equal(store.revision(), revision)
      assert.equal(notices.length, count)
    }
    const assertNotification = (index, snapshot, revision) => {
      assert.strictEqual(notices[index]?.snapshot, snapshot, `notification ${index} snapshot mismatch`)
      assert.equal(notices[index]?.revision, revision, `notification ${index} revision mismatch`)
    }

    assert.equal(store.revision(), 1, 'tool registration reads the first snapshot before subscribing')
    const initial = assertSnapshot(store.current(), 'balanced')
    initialStrategy = initial.delegationStrategy
    assert.strictEqual(store.current(), initial)
    assert.strictEqual(store.current(), initial)
    assertState(1, 0)
    report.initial = { delegationStrategy: initial.delegationStrategy, frozen: true, sameObject: true, revision: store.revision(), notifications: notices.length }

    changed = true
    await entry.update({ config: { delegationStrategy: 'aggressive' } })
    assertNoRemount()
    assertState(2, 1)
    const aggressive = assertSnapshot(store.current(), 'aggressive')
    assert.notStrictEqual(aggressive, initial)
    assert.equal(initial.delegationStrategy, 'balanced')
    assertState(2, 1)
    assertNotification(0, aggressive, 2)
    report.aggressive = { delegationStrategy: aggressive.delegationStrategy, remounted: false, lazy: false, revision: store.revision(), notifications: notices.length }

    let invalidThrew = null
    try {
      await entry.update({ config: { delegationStrategy: INVALID_STRATEGY } })
    } catch (error) {
      invalidThrew = error instanceof Error ? error.message : String(error)
    }
    assertNoRemount()
    const afterInvalid = store.current()
    assert.strictEqual(afterInvalid, aggressive, 'invalid update changed the effective snapshot')
    assertSnapshot(afterInvalid, 'aggressive')
    assertState(2, 1)
    report.invalid = { delegationStrategy: afterInvalid.delegationStrategy, sameObject: true, revision: store.revision(), notifications: notices.length, threw: invalidThrew }

    await entry.update({ config: { delegationStrategy: initialStrategy } })
    assertNoRemount()
    assertState(3, 2)
    const restored = assertSnapshot(store.current(), initialStrategy)
    changed = false
    assert.notStrictEqual(restored, aggressive)
    assert.equal(aggressive.delegationStrategy, 'aggressive')
    assertState(3, 2)
    assertNotification(1, restored, 3)
    report.restore = { delegationStrategy: restored.delegationStrategy, remounted: false, lazy: false, revision: store.revision(), notifications: notices.length }

    const settings = ctx.settings
    const tools = entry.fiber.ctx.tools
    assert.equal(typeof settings?.describe, 'function', 'ctx.settings.describe is unavailable')
    assert.equal(typeof settings?.mutate, 'function', 'ctx.settings.mutate is unavailable')
    assert.equal(typeof tools?.get, 'function', 'entry.fiber.ctx.tools.get is unavailable')
    const facts = {}
    let state = readSettingsState(ctx, entry)
    settingsInitial = { enabled: state.value.enabled, slimAutoRead: state.value.slimAutoRead }
    assert.equal(settingsInitial.enabled, true, 'default master switch must be enabled')
    assert.equal(settingsInitial.slimAutoRead, true, 'default slimAutoRead must be enabled')
    assert.equal(state.tool?.name, TOOL_NAME, `${TOOL_NAME} must be registered by default`)
    facts.default = settingsFacts(state)
    const mutateFlags = async (values, revision) => {
      settingsDirty = true
      await settings.mutate(ENTRY_ID, Object.entries(values).map(([field, value]) => ({
        op: 'set', path: [field], value,
      })), revision)
      assertNoRemount()
      return readSettingsState(ctx, entry)
    }

    state = await mutateFlags({ enabled: false }, state.descriptor.revision)
    assert.equal(state.value.enabled, false, 'master switch was not disabled')
    assert.equal(state.value.slimAutoRead, true, 'disabling master changed slimAutoRead preference')
    assert.equal(state.tool, undefined, `${TOOL_NAME} must be withdrawn when master switch is off`)
    facts.masterOff = settingsFacts(state)

    state = await mutateFlags({ enabled: true }, state.descriptor.revision)
    assert.equal(state.value.enabled, true, 'master switch was not re-enabled')
    assert.equal(state.value.slimAutoRead, true, 're-enabling master changed slimAutoRead preference')
    assert.equal(state.tool?.name, TOOL_NAME, `${TOOL_NAME} must return when master switch is on`)
    facts.masterOn = settingsFacts(state)

    state = await mutateFlags({ slimAutoRead: false }, state.descriptor.revision)
    assert.equal(state.value.enabled, true, 'master switch must stay on while checking slimAutoRead')
    assert.equal(state.value.slimAutoRead, false, 'slimAutoRead preference was not disabled')
    assert.equal(state.tool, undefined, `${TOOL_NAME} must be withdrawn when slimAutoRead is off`)
    facts.slimAutoReadOff = settingsFacts(state)
    report.settings = facts
    report.pass = true
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error)
  } finally {
    try {
      unsubscribe?.()
    } catch {
    }
    if (changed) {
      try {
        await entry.update({ config: { delegationStrategy: initialStrategy } })
      } catch (error) {
        report.restoreError = error instanceof Error ? error.message : String(error)
      }
    }
    if (settingsDirty && settingsInitial !== undefined) {
      try {
        const descriptor = readSettingsState(ctx, entry).descriptor
        await ctx.settings.mutate(ENTRY_ID, [
          { op: 'set', path: ['enabled'], value: settingsInitial.enabled },
          { op: 'set', path: ['slimAutoRead'], value: settingsInitial.slimAutoRead },
        ], descriptor.revision)
        assertNoRemount()
        const restored = readSettingsState(ctx, entry)
        assert.equal(restored.value.enabled, settingsInitial.enabled, 'settings cleanup did not restore enabled')
        assert.equal(restored.value.slimAutoRead, settingsInitial.slimAutoRead, 'settings cleanup did not restore slimAutoRead')
        assert.equal(restored.tool?.name, TOOL_NAME, `settings cleanup did not restore ${TOOL_NAME}`)
        settingsDirty = false
        if (report.settings !== null) report.settings.restored = settingsFacts(restored)
      } catch (error) {
        report.pass = false
        report.settingsRestoreError = error instanceof Error ? error.message : String(error)
      }
    }
  }

  return report
}
