/**
 * Probe in-place volatile config updates through a real DSH 0.3.0-rc.4 Loader.
 * Runs in the isolated child; the plugin owns the store and its disposal.
 */
import assert from 'node:assert/strict'
const HOST_VERSION = '0.3.0-rc.4'
const ENTRY_ID = 'auto-slim'
const ACTIVE = 2
const INVALID_STRATEGY = 'smoke-invalid-strategy'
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

export async function probeConfig(ctx, hostRequire) {
  const report = { pass: false, initial: null, aggressive: null, invalid: null, restore: null }
  let entry
  let unsubscribe
  let changed = false
  let initialStrategy = 'balanced'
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
    const assertNoRemount = () => {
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

    assert.equal(store.revision(), 0, 'initial revision must be 0 before current()')
    const initial = assertSnapshot(store.current(), 'balanced')
    initialStrategy = initial.delegationStrategy
    assert.strictEqual(store.current(), initial)
    assert.strictEqual(store.current(), initial)
    assertState(1, 1)
    assertNotification(0, initial, 1)
    report.initial = { delegationStrategy: initial.delegationStrategy, frozen: true, sameObject: true, revision: store.revision(), notifications: notices.length }

    changed = true
    await entry.update({ config: { delegationStrategy: 'aggressive' } })
    assertNoRemount()
    assertState(1, 1)
    const aggressive = assertSnapshot(store.current(), 'aggressive')
    assert.notStrictEqual(aggressive, initial)
    assert.equal(initial.delegationStrategy, 'balanced')
    assertState(2, 2)
    assertNotification(1, aggressive, 2)
    report.aggressive = { delegationStrategy: aggressive.delegationStrategy, remounted: false, lazy: true, revision: store.revision(), notifications: notices.length }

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
    assertState(2, 2)
    report.invalid = { delegationStrategy: afterInvalid.delegationStrategy, sameObject: true, revision: store.revision(), notifications: notices.length, threw: invalidThrew }

    await entry.update({ config: { delegationStrategy: initialStrategy } })
    assertNoRemount()
    assertState(2, 2)
    const restored = assertSnapshot(store.current(), initialStrategy)
    changed = false
    assert.notStrictEqual(restored, aggressive)
    assert.equal(aggressive.delegationStrategy, 'aggressive')
    assertState(3, 3)
    assertNotification(2, restored, 3)
    report.restore = { delegationStrategy: restored.delegationStrategy, remounted: false, lazy: true, revision: store.revision(), notifications: notices.length }
    report.pass = true
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error)
  } finally {
    try {
      unsubscribe?.()
    } catch {
      // The plugin owns the store; a failed unsubscribe is not a probe verdict.
    }
    if (changed) {
      try {
        await entry.update({ config: { delegationStrategy: initialStrategy } })
      } catch (error) {
        report.restoreError = error instanceof Error ? error.message : String(error)
      }
    }
  }

  return report
}
