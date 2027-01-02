import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { classifyFailure } from '../lib/failure-evidence.js'
import { RUNTIME_REASONS } from '../lib/runtime-contract.js'
import {
  MAX_ATTEMPTS_PER_TASK,
  MAX_IDENTITY_TASK_IDS,
  MAX_LOCAL_FAILED_TASKS,
  MAX_RETAINED_TASKS,
  TASK_LEDGER_DOMAIN,
  VERIFIED_CHILD_FAILURE,
  VERIFIED_CONTINUATION_FAILURE,
  VERIFIED_INTERRUPTED_FAILURE,
  VERIFIED_RESUMABLE_CONTINUATION,
  isNoSendRejectedAttempt,
  logicalTaskAttempt,
  createTaskLedger,
  getTaskLedger,
  parseTaskDependencies,
  parseTaskSource,
  stableTaskId,
} from '../lib/task-ledger.js'

const DOMAIN = 'dsh_auto_slim_tasks'
const TABLE = 'tasks'

function createMedium() {
  return { tables: new Map() }
}

function clone(value) {
  return structuredClone(value)
}

function seed(medium, taskId, record) {
  let table = medium.tables.get(TABLE)
  if (table === undefined) {
    table = new Map()
    medium.tables.set(TABLE, table)
  }
  table.set(taskId, clone(record))
}

function createStorage(medium = createMedium()) {
  const open = new Map()
  const control = {
    rejectOpen: false,
    rejectReads: false,
    failPutAfter: null,
    failPutWith: null,
    beforePut: null,
    failDeleteWith: null,
    beforeDelete: null,
    omitDelete: false,
    deleteCalls: [],
    opens: [],
  }

  const facility = {
    async open(spec) {
      control.opens.push({ name: spec.name, version: spec.version, layout: spec.layout })
      if (control.rejectOpen) throw new Error('storage open failed')
      assert.equal(spec.name, DOMAIN)
      assert.equal(spec.version, 1)
      assert.equal(spec.layout, 'per-record')
      assert.equal(spec.invalidRecords, undefined, 'corrupt records must reject the open, never be skipped')
      assert.deepEqual(Object.keys(spec.tables), [TABLE])
      if (open.has(spec.name)) {
        const error = new Error('already open')
        error.code = 'already-open'
        throw error
      }

      const tables = new Map()
      for (const [tableName, tableSpec] of Object.entries(spec.tables)) {
        const records = new Map()
        const stored = medium.tables.get(tableName) ?? new Map()
        for (const [key, raw] of stored) {
          let parsed
          try {
            parsed = tableSpec.valueSchema.parse(clone(raw))
          } catch (error) {
            const wrapped = new Error('invalid record')
            wrapped.code = 'invalid-record'
            wrapped.cause = error
            throw wrapped
          }
          records.set(key, parsed)
        }
        tables.set(tableName, records)
      }

      let closed = false
      const domain = {
        name: spec.name,
        table(name) {
          const records = tables.get(name)
          if (records === undefined) throw new Error(`no table ${name}`)
          const tableSpec = spec.tables[name]
          const handle = {
            get(key) {
              if (closed) {
                const error = new Error('domain closed')
                error.code = 'closed'
                throw error
              }
              if (control.rejectReads) throw new Error('storage read failed')
              return records.get(key)
            },
            put(key, value) {
              if (closed) {
                const error = new Error('domain closed')
                error.code = 'closed'
                return Promise.reject(error)
              }
              if (control.failPutAfter !== null) {
                if (control.failPutAfter === 0) {
                  control.failPutAfter = null
                  return Promise.reject(new Error('storage write failed'))
                }
                control.failPutAfter -= 1
              }
              if (control.failPutWith !== null) {
                const failure = typeof control.failPutWith === 'function'
                  ? control.failPutWith(key, value)
                  : control.failPutWith
                return Promise.reject(failure)
              }
              let stored
              try {
                stored = tableSpec.valueSchema.parse(clone(value))
              } catch (error) {
                return Promise.reject(error)
              }
              let gate
              if (typeof control.beforePut === 'function') {
                try {
                  gate = control.beforePut(key, stored)
                } catch (error) {
                  return Promise.reject(error)
                }
              }
              const commit = () => {
                if (closed) {
                  const error = new Error('domain closed')
                  error.code = 'closed'
                  throw error
                }
                records.set(key, stored)
                let mediumTable = medium.tables.get(name)
                if (mediumTable === undefined) {
                  mediumTable = new Map()
                  medium.tables.set(name, mediumTable)
                }
                mediumTable.set(key, clone(stored))
                return undefined
              }
              if (gate !== null && typeof gate === 'object' && typeof gate.then === 'function') {
                return Promise.resolve(gate).then(commit, error => {
                  throw error
                })
              }
              commit()
              return Promise.resolve()
            },
            delete(key) {
              control.deleteCalls.push(key)
              if (closed) {
                const error = new Error('domain closed')
                error.code = 'closed'
                return Promise.reject(error)
              }
              if (control.failDeleteWith !== null) {
                let failure
                try {
                  failure = typeof control.failDeleteWith === 'function'
                    ? control.failDeleteWith(key)
                    : control.failDeleteWith
                } catch (error) {
                  return Promise.reject(error)
                }
                return Promise.reject(failure)
              }
              let gate
              if (typeof control.beforeDelete === 'function') {
                try {
                  gate = control.beforeDelete(key)
                } catch (error) {
                  return Promise.reject(error)
                }
              }
              const commit = () => {
                if (closed) {
                  const error = new Error('domain closed')
                  error.code = 'closed'
                  throw error
                }
                const existed = records.delete(key)
                medium.tables.get(name)?.delete(key)
                return existed
              }
              if (gate !== null && typeof gate === 'object' && typeof gate.then === 'function') {
                return Promise.resolve(gate).then(commit, error => {
                  throw error
                })
              }
              return Promise.resolve(commit())
            },
            entries() {
              return records.entries()
            },
            keys() {
              return records.keys()
            },
            get size() {
              return records.size
            },
          }
          if (control.omitDelete) delete handle.delete
          return handle
        },
        async close() {
          closed = true
          open.delete(spec.name)
        },
      }
      open.set(spec.name, domain)
      return domain
    },
    get(name) {
      return open.get(name)
    },
  }
  return { facility, control, medium }
}

function ctxFor(storage) {
  return { storageDomain: storage.facility }
}

function recordOf(storage, taskId) {
  return storage.facility.get(DOMAIN)?.table(TABLE).get(taskId)
}

async function reopen(ledger, storage, medium) {
  await ledger.close()
  const next = createStorage(medium)
  return { storage: next, ledger: createTaskLedger(ctxFor(next), { recordEvent: () => {} }) }
}

async function waitFor(check, label) {
  for (let index = 0; index < 200; index += 1) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(`timed out waiting for ${label}`)
}

function mockRetentionTimers(t) {
  const pending = new Map()
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const handle = { unref() {} }
    pending.set(handle, { callback, delay })
    return handle
  })
  t.mock.method(globalThis, 'clearTimeout', handle => pending.delete(handle))
  return {
    delays: () => [...pending.values()].map(timer => timer.delay),
    fireOne() {
      assert.equal(pending.size, 1, 'the ledger must hold exactly one retry timer')
      const [handle, { callback }] = pending.entries().next().value
      pending.delete(handle)
      callback()
    },
  }
}

test('stableTaskId hashes JSON.stringify(parts) as lowercase sha256 hex', () => {
  const expected = createHash('sha256').update(JSON.stringify(['fix', 3, 'session'])).digest('hex')
  assert.equal(stableTaskId('fix', 3, 'session'), expected)
  assert.equal(stableTaskId(), createHash('sha256').update('[]').digest('hex'))
  assert.match(stableTaskId('a', 'b'), /^[0-9a-f]{64}$/)
  assert.notEqual(stableTaskId('a', 'b'), stableTaskId('ab'))
  assert.notEqual(stableTaskId('a', 'b'), stableTaskId('b', 'a'))
})

test('createTaskLedger is synchronous, singleton per ctx, and exposes the contract', async () => {
  const storage = createStorage()
  const ctx = ctxFor(storage)
  const ledger = createTaskLedger(ctx, { recordEvent: () => {} })
  assert.equal(createTaskLedger(ctx), ledger)
  for (const method of ['judgeOnce', 'close']) {
    assert.equal(typeof ledger[method], 'function')
  }
  assert.equal(ledger.mode, 'persistent')
  assert.equal(ledger.degraded, false)
  assert.equal(ledger.failed, false)
  assert.throws(() => createTaskLedger(null), TypeError)
  await ledger.close()
})

test('judgeOnce writes a durable pending claim before the judge and caches a successful result across restart', async () => {
  const medium = createMedium()
  const storage = createStorage(medium)
  const events = []
  const ledger = createTaskLedger(ctxFor(storage), { recordEvent: event => events.push(event) })
  const taskId = 'task-judge'
  let calls = 0
  let pendingSeen

  const result = await ledger.judgeOnce({ taskId, revision: 2, sessionId: 'session-1' }, async () => {
    calls += 1
    assert.ok(calls > 0)
    const pending = clone(recordOf(storage, taskId))
    pendingSeen = pending
    assert.equal(pending.judgement.status, 'pending')
    assert.equal(pending.judgement.revision, 2)
    assert.equal('outcome' in pending.judgement, false)
    return { ok: true, effort: 'high' }
  })

  assert.deepEqual(result, { ok: true, effort: 'high' })
  assert.equal(calls, 1)
  assert.deepEqual(pendingSeen.judgement, { status: 'pending', revision: 2, sessionId: 'session-1' })
  assert.deepEqual(recordOf(storage, taskId).judgement, {
    status: 'done',
    revision: 2,
    sessionId: 'session-1',
    outcome: { ok: true, effort: 'high' },
  })
  assert.equal(events.filter(event => event.type === 'auto.judge.used').length, 1)

  const again = await ledger.judgeOnce({ taskId, revision: 9 }, async () => {
    calls += 1
    throw new Error('must not judge again')
  })
  assert.deepEqual(again, { ok: true, effort: 'high' })
  assert.equal(calls, 1)
  assert.ok(events.some(event => event.type === 'auto.judge.skipped' && event.reason === 'cached'))
  assert.equal(storage.control.opens.length, 1, 'one ledger opens its domain once')

  const reopened = await reopen(ledger, storage, medium)
  const afterRestart = await reopened.ledger.judgeOnce({ taskId, revision: 3 }, async () => {
    calls += 1
    throw new Error('must not judge after restart')
  })
  assert.deepEqual(afterRestart, { ok: true, effort: 'high' })
  assert.equal(calls, 1)
  assert.deepEqual(recordOf(reopened.storage, taskId).judgement.outcome, { ok: true, effort: 'high' })
  await reopened.ledger.close()
})

test('judgeOnce propagates the original judge error but leaves the budget occupied without raw error text', async () => {
  const storage = createStorage()
  const events = []
  const ledger = createTaskLedger(ctxFor(storage), { recordEvent: event => events.push(event) })
  const taskId = 'task-abort'
  const error = new Error('ABORT_SECRET at C:/secret/path.ts token=ABC')
  error.name = 'AbortError'
  let calls = 0

  await assert.rejects(
    ledger.judgeOnce({ taskId, revision: 1 }, async () => {
      calls += 1
      throw error
    }),
    thrown => thrown === error,
  )
  assert.equal(calls, 1)
  const stored = recordOf(storage, taskId)
  assert.deepEqual(stored.judgement, { status: 'failed', revision: 1, failure: 'judge-failed' })
  const serialized = JSON.stringify(stored)
  for (const secret of ['ABORT_SECRET', 'C:/secret', 'token=ABC']) {
    assert.equal(serialized.includes(secret), false, secret)
  }
  assert.equal(JSON.stringify(events).includes('ABORT_SECRET'), false)

  const next = await ledger.judgeOnce({ taskId, revision: 2 }, async () => {
    calls += 1
    return { ok: true, effort: 'high' }
  })
  assert.deepEqual(next, { ok: false, reason: 'judge-failed' })
  assert.equal(calls, 1)
  assert.equal(events.filter(event => event.type === 'auto.judge.used').length, 1)
  await ledger.close()
})

test('concurrent judgeOnce calls coalesce into one invocation and one durable pending claim', async () => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  const taskId = 'task-race'
  let calls = 0
  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const judge = async () => {
    calls += 1
    await gate
    return { ok: true, effort: 'low' }
  }

  const first = ledger.judgeOnce({ taskId, revision: 1 }, judge)
  const second = ledger.judgeOnce({ taskId, revision: 1 }, judge)
  const third = ledger.judgeOnce({ taskId, revision: 1 }, judge)
  await waitFor(() => calls === 1, 'judge invocation')
  assert.equal(recordOf(storage, taskId).judgement.status, 'pending')
  assert.equal(calls, 1)
  release()
  const results = await Promise.all([first, second, third])
  assert.deepEqual(results, [
    { ok: true, effort: 'low' },
    { ok: true, effort: 'low' },
    { ok: true, effort: 'low' },
  ])
  assert.equal(calls, 1)
  await ledger.close()
})

test('recovered pending claims keep their budget and are counted under retention pressure', async (t) => {
  const medium = createMedium()
  for (const taskId of ['task-orphan', 'task-other-orphan']) {
    seed(medium, taskId, {
      schema: 1, taskId, attemptSeq: 0, attempts: [],
      judgement: { status: 'pending', revision: 4, sessionId: 'private-session' },
    })
  }
  const storage = createStorage(medium)
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 1 })
  const entered = deferredPromise()
  const gate = deferredPromise()
  t.after(async () => {
    gate.resolve()
    await ledger.close()
  })
  assert.equal(ledger.getRetentionStats().recoveredPendingJudgements, null, 'opening stays lazy')
  assert.deepEqual(storage.control.opens, [])
  let calls = 0
  const checkOrphan = taskId => ledger.judgeOnce({ taskId, revision: 5 }, () => {
    calls += 1
    return { ok: true, effort: 'max' }
  })
  assert.deepEqual(await checkOrphan('task-orphan'), { ok: false, reason: 'judge-pending' })
  const recovered = ledger.getRetentionStats()
  assert.equal(recovered.pendingJudgements, 2)
  assert.equal(recovered.recoveredPendingJudgements, 2)

  const live = ledger.judgeOnce({ taskId: 'task-live' }, async () => {
    entered.resolve()
    await gate.promise
    return { ok: true, effort: 'high' }
  })
  await entered.promise
  assert.equal(ledger.getRetentionStats().pendingJudgements, 3)
  await retentionJudge(ledger, 'task-old-finished')
  await retentionJudge(ledger, 'task-new-finished')
  assert.deepEqual(storage.control.deleteCalls, ['task-old-finished'])
  assert.equal(recordOf(storage, 'task-live').judgement.status, 'pending')
  gate.resolve()
  assert.deepEqual(await live, { ok: true, effort: 'high' })
  assert.equal(ledger.getRetentionStats().pendingJudgements, 2)
  assert.equal(ledger.getRetentionStats().recoveredPendingJudgements, 2)
  for (const taskId of ['task-orphan', 'task-other-orphan']) {
    assert.deepEqual(await checkOrphan(taskId), { ok: false, reason: 'judge-pending' })
    assert.equal(recordOf(storage, taskId).judgement.status, 'pending')
  }
  assert.equal(calls, 0)
})

test('judgeOnce validates judge output, caches a negative judgement, and never persists raw values', async () => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  let invalidCalls = 0
  const invalid = await ledger.judgeOnce({ taskId: 'task-invalid', revision: 1 }, async () => {
    invalidCalls += 1
    return { ok: false, reason: 'SECRET /private/path token=XYZ' }
  })
  assert.deepEqual(invalid, { ok: false, reason: 'judge-invalid' })
  assert.equal(invalidCalls, 1)
  const storedInvalid = recordOf(storage, 'task-invalid')
  assert.deepEqual(storedInvalid.judgement, { status: 'failed', revision: 1, failure: 'judge-invalid' })
  assert.equal(JSON.stringify(storedInvalid).includes('SECRET'), false)
  assert.equal(JSON.stringify(storedInvalid).includes('private'), false)
  const invalidAgain = await ledger.judgeOnce({ taskId: 'task-invalid', revision: 8 }, async () => {
    invalidCalls += 1
    return { ok: true, effort: 'high' }
  })
  assert.deepEqual(invalidAgain, { ok: false, reason: 'judge-invalid' })
  assert.equal(invalidCalls, 1)

  let negativeCalls = 0
  const negative = await ledger.judgeOnce({ taskId: 'task-negative', revision: 2 }, async () => {
    negativeCalls += 1
    return { ok: false, reason: 'timeout', detail: 'RAW_DETAIL_SECRET' }
  })
  assert.deepEqual(negative, { ok: false, reason: 'timeout' })
  assert.equal(negativeCalls, 1)
  const storedNegative = recordOf(storage, 'task-negative')
  assert.deepEqual(storedNegative.judgement, {
    status: 'done',
    revision: 2,
    outcome: { ok: false, reason: 'timeout' },
  })
  assert.equal(JSON.stringify(storedNegative).includes('RAW_DETAIL_SECRET'), false)
  const negativeAgain = await ledger.judgeOnce({ taskId: 'task-negative', revision: 3 }, async () => {
    negativeCalls += 1
    return { ok: true, effort: 'high' }
  })
  assert.deepEqual(negativeAgain, { ok: false, reason: 'timeout' })
  assert.equal(negativeCalls, 1)
  await ledger.close()
})

test('storage failures fail closed: no judge invocation, no memory fallback, and only unrecoverable failures persist', async () => {
  {
    const storage = createStorage()
    storage.control.rejectOpen = true
    const ledger = createTaskLedger(ctxFor(storage))
    let calls = 0
    const result = await ledger.judgeOnce({ taskId: 'open-fail', revision: 1 }, async () => {
      calls += 1
      return { ok: true, effort: 'high' }
    })
    assert.deepEqual(result, { ok: false, reason: 'storage-unavailable' })
    assert.equal(calls, 0)
    assert.equal(ledger.failed, true)
    assert.equal(ledger.mode, 'persistent')
    storage.control.rejectOpen = false
    const later = await ledger.judgeOnce({ taskId: 'open-fail', revision: 2 }, async () => {
      calls += 1
      return { ok: true, effort: 'high' }
    })
    assert.deepEqual(later, { ok: false, reason: 'storage-unavailable' })
    assert.equal(calls, 0)
    await ledger.close()
  }
  {
    const storage = createStorage()
    const ledger = createTaskLedger(ctxFor(storage))
    storage.control.failPutAfter = 0
    let calls = 0
    const result = await ledger.judgeOnce({ taskId: 'claim-fail', revision: 1 }, async () => {
      calls += 1
      return { ok: true, effort: 'high' }
    })
    assert.deepEqual(result, { ok: false, reason: 'persistence' })
    assert.equal(calls, 0)
    assert.equal(ledger.failed, false)
    assert.equal(recordOf(storage, 'claim-fail'), undefined)
    assert.deepEqual(await ledger.beginAttempt({ taskId: 'claim-fail', requestId: 'r-fail' }), {
      ok: true,
      attemptId: 'a1',
    })
    assert.equal(ledger.failed, false)
    await ledger.close()
  }
  {
    const medium = createMedium()
    const storage = createStorage(medium)
    const ledger = createTaskLedger(ctxFor(storage))
    storage.control.failPutAfter = 1
    let calls = 0
    const result = await ledger.judgeOnce({ taskId: 'result-fail', revision: 1 }, async () => {
      calls += 1
      return { ok: true, effort: 'high' }
    })
    assert.deepEqual(result, { ok: false, reason: 'persistence' })
    assert.equal(calls, 1)
    assert.equal(recordOf(storage, 'result-fail').judgement.status, 'pending')
    await ledger.close()
    const next = createStorage(medium)
    const reopened = createTaskLedger(ctxFor(next))
    const afterRestart = await reopened.judgeOnce({ taskId: 'result-fail', revision: 2 }, async () => {
      calls += 1
      return { ok: true, effort: 'high' }
    })
    assert.deepEqual(afterRestart, { ok: false, reason: 'judge-pending' })
    assert.equal(calls, 1)
    await reopened.close()
  }
  {
    const storage = createStorage()
    const ledger = createTaskLedger(ctxFor(storage))
    let calls = 0
    await ledger.judgeOnce({ taskId: 'read-fail', revision: 1 }, async () => {
      calls += 1
      return { ok: true, effort: 'high' }
    })
    assert.equal(calls, 1)
    storage.control.rejectReads = true
    const result = await ledger.judgeOnce({ taskId: 'read-fail', revision: 2 }, async () => {
      calls += 1
      return { ok: true, effort: 'high' }
    })
    assert.deepEqual(result, { ok: false, reason: 'storage-unavailable' })
    assert.equal(calls, 1)
    await ledger.close()
  }
})

test('a transient read failure refuses only the current operation and the same ledger recovers', async () => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage), { recordEvent: () => {} })
  const taskId = 'task-transient-read'
  assert.deepEqual(await ledger.beginAttempt({ taskId, requestId: 'read-r1', parentId: 'parent-1', role: 'fixer' }), {
    ok: true,
    attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'admitted' }), true)
  const healthy = await ledger.inspectTask(taskId)
  assert.equal(healthy.ok, true)
  assert.equal(healthy.found, true)
  assert.equal(healthy.task.attemptSeq, 1)

  storage.control.rejectReads = true
  assert.deepEqual(await ledger.inspectTask(taskId), { ok: false, reason: 'storage-unavailable' })
  assert.equal(ledger.failed, false)
  assert.deepEqual(await ledger.beginAttempt({ taskId, requestId: 'read-r2', parentId: 'parent-1', role: 'fixer' }), {
    ok: false,
    reason: 'storage-unavailable',
  })
  assert.equal(ledger.failed, false)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'running' }), false)
  assert.equal(ledger.failed, false)
  let judgeCalls = 0
  assert.deepEqual(await ledger.judgeOnce({ taskId, revision: 1 }, async () => {
    judgeCalls += 1
    return { ok: true, effort: 'high' }
  }), { ok: false, reason: 'storage-unavailable' })
  assert.equal(judgeCalls, 0)
  assert.equal(ledger.failed, false)

  storage.control.rejectReads = false
  const recovered = await ledger.inspectTask(taskId)
  assert.deepEqual(recovered, healthy)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-transient-read-next', requestId: 'read-r3' }), {
    ok: true,
    attemptId: 'a1',
  })
  assert.equal(await ledger.observe({
    taskId, attemptId: 'a1', state: 'dispatched', childId: 'child-transient-read',
  }), true)
  assert.equal((await ledger.inspectTask(taskId)).task.attempts[0].state, 'dispatched')
  await ledger.close()
})

test('an ordinary put failure refuses only that operation and every ledger operation recovers afterwards', async () => {
  const storage = createStorage()
  const events = []
  const progressEvents = []
  const ledger = createTaskLedger(ctxFor(storage), {
    recordEvent: event => events.push(event),
    onProgress: event => progressEvents.push(event),
  })

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-observe', requestId: 'r-observe' }), {
    ok: true,
    attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'task-observe', attemptId: 'a1', state: 'admitted' }), true)
  events.length = 0
  progressEvents.length = 0

  storage.control.failPutWith = new Error('disk temporarily unavailable')
  let judgeCalls = 0
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'task-judge', revision: 1 }, async () => {
    judgeCalls += 1
    return { ok: true, effort: 'high' }
  }), { ok: false, reason: 'persistence' })
  assert.equal(judgeCalls, 0)
  assert.equal(recordOf(storage, 'task-judge'), undefined)
  assert.equal(ledger.failed, false)

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-begin', requestId: 'r-begin' }), {
    ok: false,
    reason: 'persistence',
  })
  assert.equal(recordOf(storage, 'task-begin'), undefined)
  assert.equal(ledger.failed, false)

  assert.equal(await ledger.observe({
    taskId: 'task-observe', attemptId: 'a1', state: 'dispatched', childId: 'child-observe',
  }), false)
  assert.equal(recordOf(storage, 'task-observe').attempts[0].state, 'admitted')
  assert.equal(recordOf(storage, 'task-observe').attempts[0].childId, undefined)
  assert.equal(ledger.failed, false)

  assert.equal(judgeCalls, 0)
  assert.equal(events.some(event => event.type === 'auto.judge.used' && event.taskId === 'task-judge'), false)
  assert.ok(events.some(event => event.type === 'auto.judge.skipped'
    && event.taskId === 'task-judge' && event.reason === 'persistence'))
  assert.equal(events.some(event => event.type === 'task.recorded' && event.taskId === 'task-begin'), false)
  assert.equal(events.some(event => event.type === 'dispatch.gated' && event.taskId === 'task-begin'), true)
  assert.equal(progressEvents.some(event => event.type === 'attempt.write-failure'
    && event.taskId === 'task-observe' && event.cause === 'persistence'), true)
  assert.equal(events.some(event => event.type === 'child.started'), false)

  storage.control.failPutWith = null
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'task-judge', revision: 2 }, async () => {
    judgeCalls += 1
    return { ok: true, effort: 'high' }
  }), { ok: true, effort: 'high' })
  assert.equal(judgeCalls, 1)
  assert.equal(recordOf(storage, 'task-judge').judgement.status, 'done')

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-begin', requestId: 'r-begin' }), {
    ok: true,
    attemptId: 'a1',
  })
  assert.equal(recordOf(storage, 'task-begin').attemptSeq, 1)

  assert.equal(await ledger.observe({
    taskId: 'task-observe', attemptId: 'a1', state: 'dispatched', childId: 'child-observe',
  }), true)
  assert.equal(recordOf(storage, 'task-observe').attempts[0].state, 'dispatched')
  assert.equal(recordOf(storage, 'task-observe').attempts[0].childId, 'child-observe')
  assert.equal(ledger.failed, false)
  assert.equal(ledger.mode, 'persistent')
  assert.equal(ledger.degraded, false)
  await ledger.close()
})

test('a transient put failure after judging leaves the pending claim and never re-judges', async () => {
  const medium = createMedium()
  const storage = createStorage(medium)
  const ledger = createTaskLedger(ctxFor(storage))
  let calls = 0
  storage.control.failPutAfter = 1
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'task-result-transient', revision: 1 }, async () => {
    calls += 1
    return { ok: true, effort: 'high' }
  }), { ok: false, reason: 'persistence' })
  assert.equal(calls, 1)
  assert.equal(recordOf(storage, 'task-result-transient').judgement.status, 'pending')
  assert.equal(ledger.failed, false)
  assert.equal(ledger.getRetentionStats().pendingJudgements, 1)

  assert.deepEqual(await ledger.judgeOnce({ taskId: 'task-result-other', revision: 1 }, async () => ({
    ok: false,
    reason: 'timeout',
  })), { ok: false, reason: 'timeout' })
  assert.equal(recordOf(storage, 'task-result-other').judgement.status, 'done')
  assert.equal(ledger.getRetentionStats().pendingJudgements, 1)

  assert.deepEqual(await ledger.judgeOnce({ taskId: 'task-result-transient', revision: 2 }, async () => {
    calls += 1
    return { ok: true, effort: 'high' }
  }), { ok: false, reason: 'judge-pending' })
  assert.equal(calls, 1)
  assert.equal(recordOf(storage, 'task-result-transient').judgement.status, 'pending')
  await ledger.close()
})

test('unknown-state quarantines the ledger permanently while unknown errors only refuse their own call', async () => {
  const storage = createStorage()
  const progressEvents = []
  const ledger = createTaskLedger(ctxFor(storage), { onProgress: event => progressEvents.push(event) })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-quarantine', requestId: 'r1' }), {
    ok: true,
    attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'task-quarantine', attemptId: 'a1', state: 'admitted' }), true)

  const unknownErrors = [
    new Error('unknown-state'),
    Object.assign(new Error('disk io'), { code: 'EIO' }),
    Object.assign(new Error('other'), { code: 'UNKNOWN_STATE' }),
    Object.assign(new Error('numeric'), { code: 1 }),
    Object.assign(new Error('null code'), { code: null }),
    Object.defineProperty(new Error('throwing code getter'), 'code', {
      get() {
        throw new Error('code access failed')
      },
    }),
    'unknown-state',
  ]
  for (const [index, error] of unknownErrors.entries()) {
    storage.control.failPutWith = error
    assert.equal(await ledger.observe({
      taskId: 'task-quarantine', attemptId: 'a1', state: 'dispatched', childId: `child-${index}`,
    }), false)
    assert.equal(ledger.failed, false)
    assert.equal(recordOf(storage, 'task-quarantine').attempts[0].state, 'admitted')
  }
  storage.control.failPutWith = null
  assert.equal(await ledger.observe({
    taskId: 'task-quarantine', attemptId: 'a1', state: 'dispatched', childId: 'child-ok',
  }), true)
  assert.equal(recordOf(storage, 'task-quarantine').attempts[0].childId, 'child-ok')

  storage.control.failPutWith = Object.assign(new Error('backend state is unknown'), { code: 'unknown-state' })
  assert.equal(await ledger.observe({
    taskId: 'task-quarantine', attemptId: 'a1', state: 'running',
  }), false)
  assert.equal(ledger.failed, true)
  assert.equal(recordOf(storage, 'task-quarantine').attempts[0].state, 'dispatched')
  assert.equal(progressEvents.at(-1).type, 'attempt.write-failure')
  assert.equal(progressEvents.at(-1).cause, 'persistence')

  storage.control.failPutWith = null
  let calls = 0
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'task-quarantined-judge', revision: 1 }, async () => {
    calls += 1
    return { ok: true, effort: 'high' }
  }), { ok: false, reason: 'persistence' })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-quarantined-begin', requestId: 'r2' }), {
    ok: false,
    reason: 'persistence',
  })
  assert.equal(await ledger.observe({
    taskId: 'task-quarantine', attemptId: 'a1', state: 'running',
  }), false)
  assert.equal(calls, 0)
  assert.equal(recordOf(storage, 'task-quarantined-judge'), undefined)
  assert.equal(recordOf(storage, 'task-quarantined-begin'), undefined)
  assert.equal(ledger.failed, true)
  await ledger.close()

  const claimStorage = createStorage()
  const claimLedger = createTaskLedger(ctxFor(claimStorage))
  claimStorage.control.failPutWith = Object.assign(new Error('poisoned'), { code: 'unknown-state' })
  assert.deepEqual(await claimLedger.judgeOnce({ taskId: 'task-claim-quarantine', revision: 1 }, async () => {
    throw new Error('must not judge')
  }), { ok: false, reason: 'persistence' })
  claimStorage.control.failPutWith = null
  assert.equal(claimLedger.failed, true)
  assert.deepEqual(await claimLedger.beginAttempt({ taskId: 'task-claim-quarantine', requestId: 'r3' }), {
    ok: false,
    reason: 'persistence',
  })
  await claimLedger.close()
})

test('a closed domain refuses conservatively with closed semantics and never recovers as ordinary persistence', async () => {
  const storage = createStorage()
  const events = []
  const progressEvents = []
  const ledger = createTaskLedger(ctxFor(storage), {
    recordEvent: event => events.push(event),
    onProgress: event => progressEvents.push(event),
  })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-domain-closed', requestId: 'r1' }), {
    ok: true,
    attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'task-domain-closed', attemptId: 'a1', state: 'admitted' }), true)

  storage.control.failPutWith = Object.assign(new Error('domain closed'), { code: 'closed' })
  assert.equal(await ledger.observe({
    taskId: 'task-domain-closed', attemptId: 'a1', state: 'dispatched', childId: 'child-c',
  }), false)
  assert.equal(progressEvents.at(-1).type, 'attempt.write-failure')
  assert.equal(progressEvents.at(-1).cause, 'closed')
  assert.equal(recordOf(storage, 'task-domain-closed').attempts[0].state, 'admitted')

  storage.control.failPutWith = null
  let calls = 0
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'task-closed-judge', revision: 1 }, async () => {
    calls += 1
    return { ok: true, effort: 'high' }
  }), { ok: false, reason: 'closed' })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-closed-begin', requestId: 'r2' }), {
    ok: false,
    reason: 'closed',
  })
  assert.equal(await ledger.observe({
    taskId: 'task-domain-closed', attemptId: 'a1', state: 'dispatched', childId: 'child-c',
  }), false)
  assert.equal(calls, 0)
  assert.equal(recordOf(storage, 'task-closed-judge'), undefined)
  assert.equal(recordOf(storage, 'task-closed-begin'), undefined)
  assert.equal(recordOf(storage, 'task-domain-closed').attempts[0].state, 'admitted')
  assert.equal(events.some(event => event.type === 'task.recorded'
    && event.taskId === 'task-closed-begin'), false)
  assert.ok(progressEvents.some(event => event.type === 'attempt.gate'
    && event.taskId === 'task-closed-begin' && event.reason === 'closed'))
  assert.equal(progressEvents.some(event => event.type === 'attempt.write-failure'
    && event.taskId === 'task-domain-closed' && event.cause === 'closed'), true)

  await ledger.close()
  assert.equal(getTaskLedger(ctxFor(storage)), undefined)

  const claimStorage = createStorage()
  const claimLedger = createTaskLedger(ctxFor(claimStorage))
  claimStorage.control.failPutWith = Object.assign(new Error('domain closed'), { code: 'closed' })
  assert.deepEqual(await claimLedger.judgeOnce({ taskId: 'task-claim-closed', revision: 1 }, async () => {
    throw new Error('must not judge')
  }), { ok: false, reason: 'closed' })
  claimStorage.control.failPutWith = null
  assert.deepEqual(await claimLedger.judgeOnce({ taskId: 'task-claim-closed', revision: 2 }, async () => {
    throw new Error('must not judge')
  }), { ok: false, reason: 'closed' })
  await claimLedger.close()
})

function withoutAt(event) {
  const { at, ...rest } = event
  assert.equal(typeof at, 'string')
  assert.match(at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  return rest
}

test('beginAttempt and observe enforce one-way attempt states and emit sanitized single events', async () => {
  assert.equal(TASK_LEDGER_DOMAIN, 'dsh_auto_slim_tasks')
  const storage = createStorage()
  const events = []
  const ledger = createTaskLedger(ctxFor(storage), { recordEvent: event => events.push(event) })
  for (const method of ['judgeOnce', 'beginAttempt', 'observe', 'close']) {
    assert.equal(typeof ledger[method], 'function')
  }
  assert.equal(getTaskLedger(ctxFor(storage)), ledger)
  const taskId = 'task-one'
  const scopeKeys = ['C:/private/secret.ts', '/home/me/TOKEN.txt']

  const begun = await ledger.beginAttempt({
    taskId,
    requestId: 'req-1',
    parentId: 'parent-1',
    role: 'fixer',
    revision: 3,
    scopeKeys,
    councilRunId: 'council-1',
    stage: 'main',
  })
  assert.deepEqual(begun, { ok: true, attemptId: 'a1' })
  const record = recordOf(storage, taskId)
  assert.equal(record.attemptSeq, 1)
  assert.equal(record.attempts.length, 1)
  assert.deepEqual(record.attempts[0], {
    attemptId: 'a1',
    scopeDigest: createHash('sha256').update(JSON.stringify(scopeKeys)).digest('hex'),
    state: 'planned',
    requestId: 'req-1',
    parentId: 'parent-1',
    role: 'fixer',
    revision: 3,
    councilRunId: 'council-1',
    stage: 'main',
  })
  assert.equal(JSON.stringify(record).includes('secret.ts'), false)
  assert.equal(JSON.stringify(record).includes('TOKEN.txt'), false)
  assert.equal(JSON.stringify(events).includes('secret.ts'), false)
  assert.equal(events.length, 1)
  assert.deepEqual(withoutAt(events[0]), {
    type: 'task.recorded',
    taskId,
    attemptId: 'a1',
    state: 'planned',
    revision: 3,
    councilRunId: 'council-1',
  })

  assert.deepEqual(await ledger.beginAttempt({ taskId, requestId: 'req-2', revision: 3 }), {
    ok: false,
    reason: 'attempt-active',
  })
  assert.equal(events.length, 2)
  assert.deepEqual(withoutAt(events[1]), {
    type: 'dispatch.gated',
    taskId,
    state: 'planned',
    revision: 3,
    reason: 'attempt-active',
  })
  assert.equal(recordOf(storage, taskId).attemptSeq, 1)

  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'admitted', revision: 3 }), true)
  assert.equal(events.length, 2)
  assert.equal(recordOf(storage, taskId).attempts[0].state, 'admitted')

  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'dispatched' }), false)
  assert.equal(recordOf(storage, taskId).attempts[0].state, 'admitted')
  assert.equal(events.length, 2)

  const childId = 'child-real-1'
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'dispatched', childId, revision: 3 }), true)
  assert.equal(events.length, 3)
  assert.deepEqual(withoutAt(events[2]), {
    type: 'child.started',
    taskId,
    attemptId: 'a1',
    state: 'dispatched',
    childId,
    revision: 3,
    councilRunId: 'council-1',
  })
  assert.equal(recordOf(storage, taskId).attempts[0].childId, childId)

  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'dispatched', childId }), true)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'dispatched', childId: 'child-other' }), false)
  assert.equal(events.length, 3)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'running' }), true)
  assert.equal(events.length, 3)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'succeeded', revision: 4 }), true)
  assert.equal(events.length, 4)
  assert.deepEqual(withoutAt(events[3]), {
    type: 'attempt.terminal',
    taskId,
    attemptId: 'a1',
    state: 'succeeded',
    childId,
    revision: 4,
    councilRunId: 'council-1',
  })
  assert.equal(recordOf(storage, taskId).attempts[0].state, 'succeeded')

  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'succeeded', childId }), false)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'running' }), false)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'admitted' }), false)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a9', state: 'failed' }), false)
  assert.equal(events.length, 4)
  assert.equal(recordOf(storage, taskId).attempts[0].state, 'succeeded')

  assert.deepEqual(await ledger.beginAttempt({ taskId, requestId: 'req-1', continuation: true }), {
    ok: false,
    reason: 'duplicate',
  })
  assert.deepEqual(await ledger.beginAttempt({ taskId, requestId: 'req-2' }), {
    ok: false,
    reason: 'continuation-denied',
  })
  const continued = await ledger.beginAttempt({ taskId, requestId: 'req-2', continuation: true })
  assert.deepEqual(continued, { ok: true, attemptId: 'a2' })
  assert.equal(recordOf(storage, taskId).attempts[0].state, 'succeeded')
  assert.equal(recordOf(storage, taskId).attempts[1].state, 'planned')
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'failed' }), false)
  assert.equal(events.length, 7)
  assert.deepEqual(withoutAt(events[4]), {
    type: 'dispatch.gated',
    taskId,
    state: 'succeeded',
    reason: 'duplicate',
  })
  assert.deepEqual(withoutAt(events[5]), {
    type: 'dispatch.gated',
    taskId,
    state: 'succeeded',
    reason: 'continuation-denied',
  })
  assert.deepEqual(withoutAt(events[6]), {
    type: 'task.recorded',
    taskId,
    attemptId: 'a2',
    state: 'planned',
  })
  await ledger.close()
})

test('explicit resume only admits the exact verified failed attempt and a new request identity', async t => {
  const ledger = createTaskLedger({})
  t.after(() => ledger.close())
  const taskId = 'resume-task'
  const parentId = 'resume-root'
  const role = 'fixer'
  const childId = 'resume-child'
  const first = await ledger.beginAttempt({ taskId, parentId, role, requestId: 'first' })
  assert.equal(first.ok, true)
  for (const state of ['admitted', 'dispatched', 'running', 'failed']) {
    assert.equal(await ledger.observe({ taskId, attemptId: first.attemptId, state, childId,
      ...(state === 'failed' ? { reason: VERIFIED_CHILD_FAILURE } : {}) }), true)
  }
  const request = { taskId, parentId, role, continuation: true, requestId: 'next',
    resumeFromAttemptId: first.attemptId, resumeChildId: childId }
  for (const extra of [{ resumeFromAttemptId: 'a0' }, { resumeChildId: 'other-child' },
    { parentId: 'other-parent' }, { role: 'designer' }, { taskId: 'missing' }]) {
    assert.equal((await ledger.beginAttempt({ ...request, ...extra })).reason, 'continuation-denied')
  }
  assert.equal((await ledger.beginAttempt({ ...request, requestId: 'first' })).reason, 'duplicate')
  assert.equal((await ledger.beginAttempt(request)).ok, true)
  assert.equal((await ledger.beginAttempt({ ...request, requestId: 'concurrent' })).reason, 'attempt-active')
})

test('persistent interruption lookup uses the latest task or child identity without exposing recovery data', async t => {
  const storage = createStorage()
  const events = []
  const ledger = createTaskLedger(ctxFor(storage), { recordEvent: event => events.push(event) })
  const parentId = 'parent'
  const recoveryKey = stableTaskId('private-turn')
  for (const state of ['dispatched', 'running', 'unreconciled']) {
    const taskId = `task-${state}`
    const attempt = { taskId, childId: `child-${state}`, attemptId: 'a1' }
    const stage = state === 'unreconciled' ? 'continue' : 'spawn'
    assert.equal((await ledger.beginAttempt({ taskId, parentId, stage, role: 'fixer', requestId: 'first', revision: 0,
      scopeKeys: ['private-path'] })).ok, true)
    assert.equal(await ledger.observe({ ...attempt, state: 'dispatched',
      recoveryKey: state === 'dispatched' ? 'private-turn' : recoveryKey }), true)
    if (state !== 'dispatched') assert.equal(await ledger.observe({ ...attempt, state: 'running', recoveryKey: '0'.repeat(64) }), true)
    assert.equal(await ledger.findInterrupted(parentId, taskId), undefined)
    if (state === 'unreconciled') assert.equal(await ledger.observe({ ...attempt, state, reason: RUNTIME_REASONS.STOP_UNCONFIRMED }), true)
    assert.equal(recordOf(storage, taskId).attempts[0].recoveryKey, state === 'dispatched' ? undefined : recoveryKey)
  }
  assert.equal(JSON.stringify(events).includes(recoveryKey), false)
  const snapshot = clone(storage.medium)
  const next = await reopen(ledger, storage, storage.medium)
  t.after(() => next.ledger.close())
  for (const state of ['dispatched', 'running', 'unreconciled']) {
    const taskId = `task-${state}`
    const childId = `child-${state}`
    const found = await next.ledger.findInterrupted(parentId, childId)
    assert.deepEqual(found, { taskId, ...recordOf(next.storage, taskId).attempts[0] })
    assert.equal(found.scopeDigest, stableTaskId('private-path'))
    assert.deepEqual(await next.ledger.findInterrupted(parentId, taskId), found)
    assert.equal(await next.ledger.findInterrupted('other', taskId), undefined)
    assert.equal(await next.ledger.findInterrupted('other', childId), undefined)
    assert.equal('recoveryKey' in (await next.ledger.inspectTask(taskId)).task.attempts[0], false)
    const request = { taskId, parentId, role: 'fixer', stage: 'continue', continuation: true, requestId: 'next',
      resumeFromAttemptId: 'a1', resumeChildId: childId }
    assert.equal((await next.ledger.beginAttempt(request)).reason, 'unreconciled')
    assert.equal((await next.ledger.beginAttempt({ taskId, requestId: 'first', retry: true })).reason, 'unreconciled')
  }
  assert.deepEqual(storage.medium, snapshot)
})

test('verified interrupted continuation rechecks the anchor, deduplicates and commits both attempts once', async t => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  const task = { taskId: 'interrupted', parentId: 'parent', role: 'fixer', revision: 2 }
  const childId = 'child'
  const recoveryKey = stableTaskId('turn')
  for (const [stage, requestId, attemptId] of [['spawn', 'first', 'a1'], ['continue', 'second', 'a2']]) {
    assert.deepEqual(await ledger.beginAttempt({ ...task, stage, requestId, continuation: stage === 'continue' }), { ok: true, attemptId })
    const attempt = { taskId: task.taskId, childId, attemptId }
    assert.equal(await ledger.observe({ ...attempt, state: 'dispatched', recoveryKey }), true)
    assert.equal(await ledger.observe({ ...attempt, state: stage === 'spawn' ? 'succeeded' : 'unreconciled',
      ...(stage === 'continue' ? { reason: RUNTIME_REASONS.STOP_UNCONFIRMED } : {}) }), true)
  }
  const next = await reopen(ledger, storage, storage.medium)
  const resumed = next.ledger
  t.after(() => resumed.close())
  const request = { ...task, stage: 'continue', requestId: 'third', continuation: true, resumeInterrupted: true,
    resumeFromAttemptId: 'a2', resumeChildId: childId }
  const guarded = { ...request, expectedAttemptId: 'a2', continuationChildId: childId, verifyCurrent: () => true }
  const snapshot = clone(storage.medium)
  for (const extra of [{ parentId: 'other' }, { role: 'other' }, { stage: 'spawn' }, { councilRunId: 'council' },
    { resumeFromAttemptId: 'a1' }, { resumeChildId: 'other' }, { continuation: false }, { retry: true },
    { expectedAttemptId: 'a1' }, { continuationChildId: 'other' }, { verifyCurrent: () => false }, { verifyCurrent: undefined }]) {
    assert.equal((await resumed.beginAttempt({ ...guarded, ...extra })).ok, false)
  }
  for (const requestId of ['first', 'second']) assert.equal((await resumed.beginAttempt({ ...request, requestId })).reason, 'duplicate')
  next.storage.control.rejectReads = true
  assert.equal(await resumed.findInterrupted(task.parentId, childId), undefined)
  next.storage.control.rejectReads = false
  next.storage.control.failPutAfter = 0
  assert.equal((await resumed.beginAttempt(request)).reason, 'persistence')
  assert.deepEqual(storage.medium, snapshot)
  let writes = 0
  next.storage.control.beforePut = () => { writes += 1 }
  const results = await Promise.all(['third', 'fourth'].map(requestId => resumed.beginAttempt({ ...guarded, requestId })))
  assert.deepEqual(results, [{ ok: true, attemptId: 'a3' }, { ok: false, reason: 'attempt-changed' }])
  assert.equal(writes, 1)
  const attempts = recordOf(next.storage, task.taskId).attempts
  assert.deepEqual(attempts[1], { ...snapshot.tables.get(TABLE).get(task.taskId).attempts[1],
    state: 'failed', reason: VERIFIED_INTERRUPTED_FAILURE })
  assert.equal(attempts[2].state, 'planned')
  assert.equal(await resumed.findInterrupted(task.parentId, childId), undefined)
  assert.equal((await resumed.beginAttempt(request)).ok, false)
  assert.ok(await resumed.observe({ taskId: task.taskId, attemptId: 'a3', state: 'failed', noSend: true }))
  assert.equal((await resumed.beginAttempt({ ...task, requestId: 'third', retry: true })).ok, false)
  assert.equal((await resumed.beginAttempt(guarded)).reason, 'duplicate')
  assert.equal((await resumed.beginAttempt({ ...guarded, requestId: 'fourth' })).attemptId, 'a4')
  assert.ok(await resumed.observe({ taskId: task.taskId, attemptId: 'a4', state: 'unreconciled', reason: 'start-unconfirmed', childId }))
  assert.equal(await resumed.findInterrupted(task.parentId, childId), undefined)
  assert.equal((await resumed.beginAttempt({ ...guarded, requestId: 'fifth' })).ok, false)
})

test('interruption lookup and resume reject ambiguous, cancelled, unknown, council and stale attempts', async t => {
  const storage = createStorage()
  const base = { parentId: 'parent', role: 'fixer', stage: 'spawn', requestId: 'first', revision: 1,
    attemptId: 'a1', scopeDigest: stableTaskId(), state: 'running' }
  const failure = { state: 'failed', reason: VERIFIED_CHILD_FAILURE, failureClass: 'provider-transport', recoveryKey: stableTaskId('relay') }
  for (const [taskId, extra] of Object.entries({
    cancelled: { state: 'cancelled' }, uncertain: { state: 'unreconciled', reason: 'cancel-unconfirmed' },
    missing: { role: undefined }, council: { councilRunId: 'council' }, other: { stage: 'review' },
    one: { childId: 'shared' }, two: { childId: 'shared' }, stale: {},
    provider: failure, unbound: { ...failure, recoveryKey: undefined }, unclassified: { ...failure, failureClass: undefined },
    denied: { ...failure, failureClass: 'denied' }, ambiguous: { ...failure, failureClass: 'delivery-unknown' },
    unknown: { ...failure, failureClass: 'unknown' }, continuation: { ...failure, stage: 'continue' },
    wrongReason: { ...failure, reason: VERIFIED_CONTINUATION_FAILURE },
  })) seed(storage.medium, taskId, { schema: 1, taskId, attemptSeq: 1, attempts: [{ ...base, childId: `child-${taskId}`, ...extra }] })
  const ledger = createTaskLedger(ctxFor(storage))
  t.after(() => ledger.close())
  for (const { taskId, attempts: [{ childId }] } of storage.medium.tables.get(TABLE).values()) {
    if (taskId === 'stale') {
      assert.equal((await ledger.findInterrupted(base.parentId, childId)).taskId, taskId)
      assert.equal(await ledger.observe({ taskId, childId, attemptId: 'a1', state: 'succeeded' }), true)
    }
    const expected = taskId === 'provider' ? { taskId, childId, ...base, ...failure } : undefined
    assert.deepEqual(await ledger.findInterrupted(base.parentId, childId), expected)
    assert.deepEqual(await ledger.findInterrupted(base.parentId, taskId), expected)
    assert.equal(await ledger.findInterrupted('other', childId), undefined)
    assert.equal((await ledger.beginAttempt({ taskId, parentId: base.parentId, role: base.role, requestId: 'next',
      stage: 'continue', continuation: true, resumeFromAttemptId: 'a1', resumeChildId: childId, resumeInterrupted: true })).ok, false)
  }
})

test('cold lookup accepts a first delivery after same-request preflight failures, even after an unsent continuation', async t => {
  const storage = createStorage()
  const base = { parentId: 'parent', role: 'fixer', stage: 'spawn', requestId: 'first', revision: 1,
    scopeDigest: stableTaskId(), state: 'failed' }
  const continuation = { stage: 'continue', requestId: 'next' }
  for (const [taskId, before, after] of [
    ['retry', {}], ['rejected', {}, { ...continuation, noSend: true }],
    ['priorChild', { childId: 'earlier' }], ['cancelled', { state: 'cancelled' }],
    ['wrongRequest', { requestId: 'other' }], ['missingOwner', { parentId: undefined }],
    ['laterDelivery', {}, { ...continuation, childId: 'later' }], ['unconfirmed', {}, continuation],
    ['laterSpawn', {}, { noSend: true }],
  ]) {
    const attempts = [
      { ...base, attemptId: 'a1', reason: 'invalid-selection', ...before },
      { ...base, attemptId: 'a2', childId: `child-${taskId}`, reason: VERIFIED_CHILD_FAILURE,
        failureClass: 'transient-provider', recoveryKey: stableTaskId(taskId) },
    ]
    if (after) attempts.push({ ...base, attemptId: 'a3', ...after })
    seed(storage.medium, taskId, { schema: 1, taskId, attemptSeq: attempts.length, attempts })
  }
  const ledger = createTaskLedger(ctxFor(storage))
  t.after(() => ledger.close())
  for (const { taskId, attempts } of storage.medium.tables.get(TABLE).values()) {
    const expected = taskId === 'retry' || taskId === 'rejected' ? { taskId, ...attempts[1] } : undefined
    assert.deepEqual(await ledger.findInterrupted(base.parentId, taskId), expected, taskId)
    assert.deepEqual(await ledger.findInterrupted(base.parentId, attempts[1].childId), expected, taskId)
  }
})

test('a provably no-send rejected continuation is skipped as logical predecessor without weakening dedupe or general failures', async t => {
  const ledger = createTaskLedger({})
  t.after(() => ledger.close())
  const parentId = 'parent-1'
  const role = 'fixer'
  const childId = 'no-send-child'
  const seedSucceeded = async (taskId, requestId) => {
    assert.deepEqual(await ledger.beginAttempt({ taskId, parentId, role, requestId }), { ok: true, attemptId: 'a1' })
    for (const state of ['admitted', 'dispatched', 'running', 'succeeded']) {
      assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state, childId }), true)
    }
  }

  const taskId = 'no-send-task'
  await seedSucceeded(taskId, 'first')
  assert.deepEqual(await ledger.beginAttempt({ taskId, parentId, role, requestId: 'blocked', continuation: true }), { ok: true, attemptId: 'a2' })
  assert.equal(await ledger.observe({ taskId, attemptId: 'a2', state: 'admitted' }), true)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a2', state: 'failed', reason: 'CHILD_RUN_STATE_CHANGED', noSend: true }), true)
  const inspected = await ledger.inspectTask(taskId)
  assert.deepEqual(inspected.task.attempts[1], {
    attemptId: 'a2',
    state: 'failed',
    parentId,
    role,
    noSend: true,
  })
  assert.equal(inspected.task.attempts[1].verifiedFailure, undefined)
  assert.equal(inspected.task.attempts[1].resumableFailure, undefined)
  assert.equal(isNoSendRejectedAttempt(inspected.task.attempts[1]), true)
  assert.equal(logicalTaskAttempt(inspected.task.attempts).attemptId, 'a1')

  assert.deepEqual(await ledger.beginAttempt({ taskId, parentId, role, requestId: 'blocked', continuation: true }), {
    ok: false, reason: 'duplicate',
  })
  assert.deepEqual(await ledger.beginAttempt({
    taskId, parentId, role, requestId: 'wrong-anchor', continuation: true,
    resumeFromAttemptId: 'a2', resumeChildId: childId,
  }), { ok: false, reason: 'continuation-denied' })
  assert.deepEqual(await ledger.beginAttempt({
    taskId, parentId, role, requestId: 'wrong-child', continuation: true,
    resumeFromAttemptId: 'a1', resumeChildId: 'other-child',
  }), { ok: false, reason: 'continuation-denied' })
  assert.deepEqual(await ledger.beginAttempt({
    taskId, parentId, role, requestId: 'anchored-next', continuation: true,
    resumeFromAttemptId: 'a1', resumeChildId: childId,
  }), { ok: true, attemptId: 'a3' })
  assert.equal(await ledger.observe({ taskId, attemptId: 'a3', state: 'cancelled', reason: 'aborted' }), true)

  for (const [id, requestId, state, reason, noSend] of [
    ['general-failed', 'failed', 'failed', 'send-failed', undefined],
    ['general-cancelled', 'cancelled', 'cancelled', 'cancelled', undefined],
    ['started-failed', 'started', 'failed', 'CHILD_RUN_STATE_CHANGED', true],
  ]) {
    const failedTaskId = `no-send-${id}`
    await seedSucceeded(failedTaskId, `first-${id}`)
    assert.deepEqual(await ledger.beginAttempt({ taskId: failedTaskId, parentId, role, requestId: `${requestId}-next`, continuation: true }), { ok: true, attemptId: 'a2' })
    if (id === 'started-failed') {
      assert.equal(await ledger.observe({ taskId: failedTaskId, attemptId: 'a2', state: 'admitted' }), true)
      assert.equal(await ledger.observe({ taskId: failedTaskId, attemptId: 'a2', state: 'dispatched', childId }), true)
      assert.equal(await ledger.observe({ taskId: failedTaskId, attemptId: 'a2', state: 'running' }), true)
    } else {
      assert.equal(await ledger.observe({ taskId: failedTaskId, attemptId: 'a2', state: 'admitted' }), true)
    }
    assert.equal(await ledger.observe({
      taskId: failedTaskId, attemptId: 'a2', state, reason, ...(noSend ? { noSend: true } : {}),
    }), true)
    const history = await ledger.inspectTask(failedTaskId)
    assert.equal(history.task.attempts[1].noSend, undefined, id)
    assert.equal(logicalTaskAttempt(history.task.attempts).attemptId, 'a2', id)
    assert.deepEqual(await ledger.beginAttempt({
      taskId: failedTaskId, parentId, role, requestId: `after-${id}`, continuation: true,
    }), { ok: false, reason: 'continuation-denied' }, id)
    assert.deepEqual(await ledger.beginAttempt({
      taskId: failedTaskId, parentId, role, requestId: `anchor-${id}`, continuation: true,
      resumeFromAttemptId: 'a1', resumeChildId: childId,
    }), { ok: false, reason: 'continuation-denied' }, id)
  }
})

test('notification facts survive reload on the original task, attempt and kind without message contents', async t => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  const id = { taskId: 'task', attemptId: 'a1' }
  const fact = { messageId: 'm1', kind: 'background', state: 'unconfirmed' }
  const record = { ...id, ...fact, body: 'PRIVATE_TEXT', content: ['PRIVATE_CONTENT'] }
  const first = { taskId: id.taskId, parentId: 'parent', role: 'fixer', requestId: 'first' }
  const owner = { childId: 'child' }
  await ledger.beginAttempt(first)
  assert.equal(await ledger.recordNotification(record), false, 'no child bound yet')
  await ledger.observe({ ...id, ...owner, state: 'dispatched' })
  assert.equal(await ledger.recordNotification(record), true)
  assert.equal(await ledger.observe({ ...id, ...owner, state: 'succeeded' }), true)
  const next = await ledger.beginAttempt({ ...first, requestId: 'next', continuation: true })
  const second = { taskId: id.taskId, attemptId: next.attemptId }
  await ledger.observe({ ...second, ...owner, state: 'dispatched' })
  const otherKind = { messageId: 'm2', kind: 'interruption', state: 'queued' }
  const otherAttempt = { ...fact, messageId: 'm3' }
  assert.deepEqual(await Promise.all([
    ledger.recordNotification({ ...id, ...otherKind }),
    ledger.recordNotification({ ...second, ...otherAttempt }),
    ledger.recordNotification({ ...record, state: 'queued' }),
    ledger.observe({ ...second, ...owner, state: 'running' }),
  ]), [true, true, true, true])
  const otherTask = { taskId: 'other-task', attemptId: 'a1' }
  await ledger.beginAttempt({ ...first, taskId: otherTask.taskId, parentId: 'other-parent' })
  await ledger.observe({ ...otherTask, ...owner, state: 'dispatched' })
  assert.ok(await ledger.recordNotification({ ...otherTask, ...fact }))
  assert.doesNotMatch(JSON.stringify(recordOf(storage, id.taskId)), /PRIVATE_|body|content/)

  const { ledger: reopened } = await reopen(ledger, storage, storage.medium)
  t.after(reopened.close)
  const queued = { ...fact, state: 'queued' }
  const expected = [{ ...id, ...owner, ...queued }, { ...id, ...owner, ...otherKind }, { ...second, ...owner, ...otherAttempt }]
  assert.deepEqual(await reopened.listNotifications('parent'), expected)
  assert.deepEqual(await reopened.listNotifications('other-parent'), [{ ...otherTask, ...owner, ...fact }])
  assert.deepEqual(await reopened.listNotifications('stranger'), [])
  const history = (await reopened.inspectTask(id.taskId)).task.attempts
  assert.deepEqual(history.map(a => [a.state, a.notifications]), [['succeeded', [queued, otherKind]], ['running', [otherAttempt]]])
  history[0].notifications[0].state = 'delivered'
  assert.deepEqual(await reopened.listNotifications('parent'), expected, 'inspection cannot mutate the stored facts')
  assert.ok(await reopened.recordNotification({ ...record, state: 'delivered' }))
  assert.ok(await reopened.recordNotification({ ...record, state: 'acknowledged' }))
  assert.deepEqual(await reopened.listNotifications('parent'), [{ ...expected[0], state: 'acknowledged' }, ...expected.slice(1)])
})

test('notification updates reject stale identity, regression and storage failures without changing task ownership', async t => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  t.after(ledger.close)
  const id = { taskId: 'task', attemptId: 'a1' }
  const fact = { ...id, messageId: 'm', kind: 'recovery-failure', state: 'queued' }
  await ledger.beginAttempt({ taskId: id.taskId, parentId: 'parent' })
  await ledger.observe({ ...id, childId: 'child', state: 'dispatched' })
  storage.control.failPutAfter = 0
  assert.equal(await ledger.recordNotification(fact), false)
  assert.deepEqual(await ledger.listNotifications('parent'), [])
  assert.equal(await ledger.recordNotification(fact), true)
  const before = clone(storage.medium)
  for (const change of [{ messageId: 'another' }, { state: 'unconfirmed' }, { kind: 'private body' },
    { parentId: 'foreign', state: 'delivered' }, { childId: 'foreign', state: 'delivered' },
    { state: 'unknown' }, { taskId: 'other' }, { attemptId: 'a2' }, { messageId: '' }]) {
    assert.equal(await ledger.recordNotification({ ...fact, ...change }), false)
  }
  assert.deepEqual(storage.medium, before)
  const update = state => ledger.recordNotification({ ...fact, state })
  assert.deepEqual(await Promise.all(['delivered', 'queued', 'not_delivered', 'delivered', 'acknowledged', 'delivered'].map(update)),
    [true, false, false, true, true, false])
  const discarded = { ...fact, kind: 'interruption', messageId: 'm2', state: 'not_delivered' }
  assert.ok(await ledger.recordNotification(discarded))
  assert.equal(await ledger.recordNotification({ ...discarded, state: 'queued' }), false)
  assert.equal((await ledger.inspectTask('task')).task.attempts[0].state, 'dispatched')
  await ledger.close()
  assert.equal(await update('acknowledged'), false)
  assert.equal(await ledger.listNotifications('parent'), undefined)
})

test('only an anchored resume can continue a verified provider failure, including a safe failed continuation', async t => {
  const ledger = createTaskLedger(ctxFor(createStorage()))
  t.after(() => ledger.close())
  const childId = 'child'
  for (const [nextCode, nextClass] of [
    ['TRANSPORT', 'provider-transport'],
    ['SERVER', 'transient-provider'],
    ['TIMEOUT', 'delivery-unknown'],
    ['AUTH', 'denied'],
    ['CANCELLED', 'unknown'],
  ]) {
    const task = { taskId: `transport-${nextCode}`, parentId: 'parent', role: 'fixer' }
    let current = await ledger.beginAttempt({ ...task, stage: 'spawn', requestId: 'first' })
    for (const [reason, code, expectedClass, allowed] of [
      [VERIFIED_CHILD_FAILURE, 'TRANSPORT', 'provider-transport', true],
      [VERIFIED_RESUMABLE_CONTINUATION, nextCode, nextClass, ['SERVER', 'TRANSPORT'].includes(nextCode)],
    ]) {
      const attempt = { taskId: task.taskId, attemptId: current.attemptId, childId }
      for (const state of ['admitted', 'dispatched', 'running']) {
        assert.equal(await ledger.observe({ ...attempt, state }), true)
      }
      assert.equal(await ledger.observe({ ...attempt, state: 'failed', reason, failureClass: classifyFailure({ code }) }), true)
      const latest = (await ledger.inspectTask(task.taskId)).task.attempts.at(-1)
      const next = { ...task, stage: 'continue', continuation: true, requestId: `after-${attempt.attemptId}` }
      assert.equal((await ledger.beginAttempt({ ...next, continuationChildId: childId })).reason, 'continuation-denied')
      if (attempt.attemptId === 'a2') {
        for (const mismatch of [{ resumeChildId: 'other' }, { resumeFromAttemptId: 'a1' }, { role: 'explorer' }, { parentId: 'other' }]) {
          assert.equal((await ledger.beginAttempt({ ...next, resumeFromAttemptId: 'a2', resumeChildId: childId, ...mismatch })).reason,
            'continuation-denied')
        }
      }
      current = await ledger.beginAttempt({ ...next, resumeFromAttemptId: attempt.attemptId, resumeChildId: childId })
      assert.deepEqual([latest.failureClass, latest.verifiedFailure, latest.resumableFailure, current.ok],
        [expectedClass, true, allowed ? true : undefined, allowed], `${reason}: ${code}`)
      if (!allowed) assert.equal(current.reason, 'continuation-denied')
    }
  }
})

test('inspection marks unclassified verified continuation failures as verified but not resumable', async t => {
  const ledger = createTaskLedger({})
  t.after(() => ledger.close())
  const taskId = 'continuation-verified'
  const childId = 'continuation-child'
  assert.deepEqual(await ledger.beginAttempt({
    taskId, parentId: 'parent-1', role: 'fixer', requestId: 'first',
  }), { ok: true, attemptId: 'a1' })
  for (const state of ['admitted', 'dispatched', 'running', 'failed']) {
    assert.equal(await ledger.observe({
      taskId,
      attemptId: 'a1',
      state,
      childId,
      ...(state === 'failed' ? { reason: VERIFIED_CONTINUATION_FAILURE } : {}),
    }), true)
  }
  assert.deepEqual((await ledger.inspectTask(taskId)).task.attempts, [{
    attemptId: 'a1',
    state: 'failed',
    childId,
    parentId: 'parent-1',
    role: 'fixer',
    verifiedFailure: true,
  }])
  assert.deepEqual(await ledger.beginAttempt({
    taskId,
    parentId: 'parent-1',
    role: 'fixer',
    requestId: 'next',
    continuation: true,
    resumeFromAttemptId: 'a1',
    resumeChildId: childId,
  }), { ok: false, reason: 'continuation-denied' })

  const childTask = 'child-verified'
  assert.equal((await ledger.beginAttempt({
    taskId: childTask, parentId: 'parent-1', role: 'fixer', requestId: 'first',
  })).ok, true)
  for (const state of ['admitted', 'dispatched', 'running', 'failed']) {
    assert.equal(await ledger.observe({
      taskId: childTask,
      attemptId: 'a1',
      state,
      childId,
      ...(state === 'failed' ? { reason: VERIFIED_CHILD_FAILURE } : {}),
    }), true)
  }
  assert.deepEqual((await ledger.inspectTask(childTask)).task.attempts[0], {
    attemptId: 'a1',
    state: 'failed',
    childId,
    parentId: 'parent-1',
    role: 'fixer',
    verifiedFailure: true,
    resumableFailure: true,
  })
})

test('inspection exposes verifiedCancellation only for the verified cancellation reason', async t => {
  const ledger = createTaskLedger({})
  t.after(() => ledger.close())
  assert.equal(RUNTIME_REASONS.VERIFIED_CANCELLATION, 'aborted-verified')
  for (const [taskId, reason, verified] of [
    ['cancel-verified', RUNTIME_REASONS.VERIFIED_CANCELLATION, true],
    ['cancel-legacy-aborted', 'aborted', false],
    ['cancel-legacy-cancelled', 'cancelled', false],
    ['cancel-without-reason', undefined, false],
  ]) {
    const childId = taskId + '-child'
    assert.deepEqual(await ledger.beginAttempt({
      taskId, parentId: 'parent-1', role: 'fixer', requestId: 'first-' + taskId,
    }), { ok: true, attemptId: 'a1' })
    for (const state of ['admitted', 'dispatched', 'running', 'cancelled']) {
      assert.equal(await ledger.observe({
        taskId,
        attemptId: 'a1',
        state,
        childId,
        ...(state === 'cancelled' && reason !== undefined ? { reason } : {}),
      }), true, taskId + ': ' + state)
    }
    assert.deepEqual((await ledger.inspectTask(taskId)).task.attempts, [{
      attemptId: 'a1',
      state: 'cancelled',
      childId,
      parentId: 'parent-1',
      role: 'fixer',
      ...(verified ? { verifiedCancellation: true } : {}),
    }], taskId)
  }
})

test('persistent inspection matches raw terminal evidence only on the last physical attempt, never a no-send tail', async t => {
  const storage = createStorage()
  const scopeDigest = stableTaskId()
  const original = { reason: VERIFIED_CHILD_FAILURE, failureClass: 'provider-transport' }
  const failure = { ...original, reason: VERIFIED_CONTINUATION_FAILURE }
  const cancellation = { reason: RUNTIME_REASONS.VERIFIED_CANCELLATION }
  const legacy = { reason: 'aborted' }
  const rejected = { reason: 'CHILD_RUN_STATE_CHANGED' }
  const first = { attemptId: 'a1', scopeDigest, stage: 'spawn', childId: 'child', state: 'failed', ...original }
  for (const [taskId, tail] of Object.entries({
    failed: { childId: 'child', state: 'failed', ...failure },
    unverified: { childId: 'child', state: 'failed', reason: 'child-error' },
    cancelled: { childId: 'child', state: 'cancelled', ...cancellation },
    legacy: { childId: 'child', state: 'cancelled', ...legacy },
    unsent: { state: 'failed', noSend: true, ...rejected },
  })) {
    const last = { attemptId: 'a2', scopeDigest, stage: 'continue', ...tail }
    seed(storage.medium, taskId, { schema: 1, taskId, attemptSeq: 2, attempts: [first, last] })
  }
  const ledger = createTaskLedger(ctxFor(storage))
  t.after(() => ledger.close())

  for (const [taskId, evidence, matches] of [
    ['failed', failure, true],
    ['failed', original, false],
    ['failed', { failureClass: failure.failureClass }, false],
    ['failed', { reason: failure.reason }, false],
    ['failed', { ...failure, failureClass: 'transient-provider' }, false],
    ['unverified', { reason: 'child-error' }, true],
    ['cancelled', cancellation, true],
    ['cancelled', legacy, false],
    ['legacy', legacy, true],
    ['unsent', rejected, false],
    ['unsent', original, false],
  ]) {
    const plain = await ledger.inspectTask(taskId)
    const tail = plain.task.attempts.at(-1)
    assert.equal('evidenceMatches' in plain, false, taskId)
    assert.equal('reason' in tail, false, taskId)
    assert.equal(tail.verifiedFailure, taskId === 'failed' ? true : undefined, taskId)
    assert.equal(tail.verifiedCancellation, taskId === 'cancelled' ? true : undefined, taskId)
    assert.deepEqual(await ledger.inspectTask(taskId, evidence), { ...plain, evidenceMatches: matches },
      `${taskId}: ${JSON.stringify(evidence)}`)
  }
})

test('retry is authorized only for same-process failed attempts and never after restart or cancellation', async () => {
  const medium = createMedium()
  const storage = createStorage(medium)
  const ledger = createTaskLedger(ctxFor(storage))

  const first = await ledger.beginAttempt({ taskId: 'task-retry', requestId: 'req-f' })
  assert.deepEqual(first, { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-retry', attemptId: 'a1', state: 'dispatched', childId: 'child-f1' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-retry', attemptId: 'a1', state: 'failed', reason: 'boom' }), true)
  assert.equal(recordOf(storage, 'task-retry').attempts[0].reason, 'boom')
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-retry', requestId: 'req-f', retry: true }), {
    ok: true,
    attemptId: 'a2',
  })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-retry', requestId: 'req-f', retry: true }), {
    ok: false,
    reason: 'attempt-active',
  })
  assert.equal(await ledger.observe({ taskId: 'task-retry', attemptId: 'a2', state: 'dispatched', childId: 'child-f2' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-retry', attemptId: 'a2', state: 'failed', reason: 'C:/secret/path boom' }), true)
  assert.equal(recordOf(storage, 'task-retry').attempts[1].reason, 'redacted')

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-cancel', requestId: 'req-c' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-cancel', attemptId: 'a1', state: 'dispatched', childId: 'child-c' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-cancel', attemptId: 'a1', state: 'cancelled', reason: 'user' }), true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-cancel', requestId: 'req-c', retry: true }), {
    ok: false,
    reason: 'retry-denied',
  })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-cancel', requestId: 'req-c2', continuation: true }), {
    ok: false,
    reason: 'continuation-denied',
  })

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-succ', requestId: 'req-s' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-succ', attemptId: 'a1', state: 'dispatched', childId: 'child-s' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-succ', attemptId: 'a1', state: 'succeeded' }), true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-succ', requestId: 'req-s', retry: true }), {
    ok: false,
    reason: 'retry-denied',
  })

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-noreq' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-noreq', attemptId: 'a1', state: 'failed', reason: 'pre-dispatch' }), true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-noreq', retry: true }), { ok: true, attemptId: 'a2' })
  assert.equal(await ledger.observe({ taskId: 'task-noreq', attemptId: 'a2', state: 'failed', reason: 'pre-dispatch' }), true)

  await ledger.close()
  const next = createStorage(medium)
  const reopened = createTaskLedger(ctxFor(next))
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-retry', requestId: 'req-f', retry: true }), {
    ok: false,
    reason: 'retry-denied',
  })
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-retry', requestId: 'req-f2', continuation: true }), {
    ok: false,
    reason: 'continuation-denied',
  })
  const noReqRestart = await reopened.beginAttempt({ taskId: 'task-noreq', retry: true })
  assert.deepEqual(noReqRestart, { ok: false, reason: 'retry-denied' })
  await reopened.close()
})

test('a second ledger can inspect a live attempt without claiming it or writing back', async t => {
  const storage = createStorage()
  const owner = createTaskLedger(ctxFor(storage))
  t.after(() => owner.close())
  const taskId = 'task-live'
  const { attemptId } = await owner.beginAttempt({ taskId })
  for (const state of ['admitted', 'dispatched', 'running', 'succeeded']) {
    const attempt = { attemptId, state, childId: 'child-1' }
    assert.equal(await owner.observe({ taskId, ...attempt }), true)
    assert.deepEqual((await owner.inspectTask(taskId)).task.attempts, [attempt])

    const other = createStorage(storage.medium)
    other.control.beforePut = t.mock.fn()
    const reader = createTaskLedger(ctxFor(other))
    t.after(() => reader.close())
    const expected = state === 'succeeded' ? attempt : { ...attempt, localOwnershipUnverified: true }
    assert.deepEqual((await reader.inspectTask(taskId)).task.attempts, [expected])
    assert.equal(other.control.beforePut.mock.callCount(), 0)
    assert.deepEqual(other.control.deleteCalls, [])
  }
})

test('a non-terminal attempt from a previous process is reported as unreconciled and only reconciles with a real startup record', async () => {
  const medium = createMedium()
  const storage = createStorage(medium)
  const events = []
  const ledger = createTaskLedger(ctxFor(storage), { recordEvent: event => events.push(event) })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-open', requestId: 'req-1' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-open', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-open', attemptId: 'a1', state: 'dispatched', childId: 'child-1' }), true)
  assert.equal(events.filter(event => event.type === 'child.started').length, 1)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-planned', requestId: 'req-p' }), { ok: true, attemptId: 'a1' })
  await ledger.close()

  const next = createStorage(medium)
  const reopened = createTaskLedger(ctxFor(next), { recordEvent: event => events.push(event) })
  const snapshot = clone(medium)
  assert.deepEqual((await reopened.inspectTask('task-open')).task.attempts, [
    { attemptId: 'a1', state: 'dispatched', childId: 'child-1', localOwnershipUnverified: true },
  ])
  assert.deepEqual((await reopened.inspectTask('task-planned')).task.attempts, [
    { attemptId: 'a1', state: 'planned', localOwnershipUnverified: true },
  ])
  assert.deepEqual(medium, snapshot)
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-open', requestId: 'req-2', continuation: true }), {
    ok: false,
    reason: 'unreconciled',
  })
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-open', requestId: 'req-1', retry: true }), {
    ok: false,
    reason: 'unreconciled',
  })
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a1', state: 'running' }), false)
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a1', state: 'dispatched', childId: 'child-1' }), false)
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a1', state: 'unreconciled' }), true)
  assert.equal(recordOf(next, 'task-open').attempts[0].state, 'unreconciled')
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a1', state: 'running' }), false)
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a1', state: 'succeeded' }), true)
  const terminal = events.filter(event => event.type === 'attempt.terminal')
  assert.equal(terminal.length, 1)
  assert.deepEqual(withoutAt(terminal[0]), {
    type: 'attempt.terminal',
    taskId: 'task-open',
    attemptId: 'a1',
    state: 'succeeded',
    childId: 'child-1',
  })
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-open', requestId: 'req-2', continuation: true }), {
    ok: true,
    attemptId: 'a2',
  })
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a1', state: 'failed' }), false)
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a2', state: 'succeeded' }), false)

  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-planned', requestId: 'req-q' }), {
    ok: false,
    reason: 'unreconciled',
  })
  assert.equal(await reopened.observe({ taskId: 'task-planned', attemptId: 'a1', state: 'succeeded', childId: 'forged-child' }), false)
  assert.equal(await reopened.observe({ taskId: 'task-planned', attemptId: 'a1', state: 'failed', reason: 'unknown' }), false)
  assert.equal(recordOf(next, 'task-planned').attempts[0].state, 'planned')
  assert.equal(await reopened.observe({ taskId: 'task-planned', attemptId: 'a1', state: 'unreconciled' }), true)
  assert.equal(await reopened.observe({ taskId: 'task-planned', attemptId: 'a1', state: 'failed', reason: 'unknown' }), false)
  assert.equal(await reopened.observe({ taskId: 'task-planned', attemptId: 'a1', state: 'succeeded', childId: 'forged-child' }), false)
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-planned', requestId: 'req-q', continuation: true }), {
    ok: false,
    reason: 'unreconciled',
  })
  await reopened.close()
})

test('an unreconciled attempt can attach its first real childId once and reconcile the terminal with it', async () => {
  const ledger = createTaskLedger({})
  try {
    assert.deepEqual(await ledger.beginAttempt({ taskId: 'attached-child', requestId: 'req-a' }), { ok: true, attemptId: 'a1' })
    assert.equal(await ledger.observe({ taskId: 'attached-child', attemptId: 'a1', state: 'admitted' }), true)
    assert.equal(await ledger.observe({
      taskId: 'attached-child', attemptId: 'a1', state: 'unreconciled', childId: 'child-1', reason: 'start-unconfirmed',
    }), true)
    assert.deepEqual((await ledger.inspectTask('attached-child')).task.attempts, [
      { attemptId: 'a1', state: 'unreconciled', childId: 'child-1' },
    ])
    assert.equal(await ledger.observe({
      taskId: 'attached-child', attemptId: 'a1', state: 'unreconciled', childId: 'child-2', reason: 'start-unconfirmed',
    }), false, 'a conflicting childId never attaches to the attempt')
    assert.equal(await ledger.observe({
      taskId: 'attached-child', attemptId: 'a1', state: 'unreconciled', reason: 'start-unconfirmed',
    }), true, 'the same unreconciled state remains idempotent')
    assert.equal(await ledger.observe({ taskId: 'attached-child', attemptId: 'a1', state: 'succeeded' }), true)
    assert.deepEqual((await ledger.inspectTask('attached-child')).task.attempts, [
      { attemptId: 'a1', state: 'succeeded', childId: 'child-1' },
    ])
  } finally {
    await ledger.close()
  }
})

test('opt-in replay refusal returns only the recorded state, including after reopen', async () => {
  const medium = createMedium()
  const storage = createStorage(medium)
  const ledger = createTaskLedger(ctxFor(storage))
  const done = { taskId: 'replay-finished', requestId: 'req-finished' }
  const pending = { taskId: 'replay-pending', requestId: 'req-pending' }
  assert.deepEqual(await ledger.beginAttempt({ ...done, includeState: true }), { ok: true, attemptId: 'a1' })
  assert.deepEqual(await ledger.beginAttempt({ ...done, includeState: true }), { ok: false, reason: 'attempt-active', state: 'planned' })
  await ledger.observe({ taskId: done.taskId, attemptId: 'a1', state: 'admitted' })
  await ledger.observe({ taskId: done.taskId, attemptId: 'a1', state: 'dispatched', childId: 'finished-child' })
  assert.equal(await ledger.observe({ taskId: done.taskId, attemptId: 'a1', state: 'succeeded' }), true)
  await ledger.beginAttempt(pending)
  await ledger.observe({ taskId: pending.taskId, attemptId: 'a1', state: 'admitted' })
  await ledger.observe({ taskId: pending.taskId, attemptId: 'a1', state: 'dispatched', childId: 'pending-child' })
  await ledger.observe({ taskId: pending.taskId, attemptId: 'a1', state: 'running' })
  await ledger.close()
  const reopened = createTaskLedger(ctxFor(createStorage(medium)))
  assert.deepEqual(await reopened.beginAttempt({ ...done, includeState: true }), { ok: false, reason: 'duplicate', state: 'succeeded' })
  assert.deepEqual(await reopened.beginAttempt(done), { ok: false, reason: 'duplicate' })
  assert.deepEqual(await reopened.beginAttempt({ ...pending, includeState: true }), { ok: false, reason: 'unreconciled', state: 'running' })
  await reopened.close()
})

test('optional identityTaskIds fence refuses a conflicting role record read-only and enforces its bound', async () => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'role-explorer', requestId: 'req-shared', parentId: 'parent-1', role: 'explorer',
    includeState: true, identityTaskIds: ['role-oracle', 'role-fixer'],
  }), { ok: true, attemptId: 'a1' })
  const before = structuredClone(recordOf(storage, 'role-explorer'))
  assert.equal(Object.hasOwn(before.attempts[0], 'identityTaskIds'), false, 'fence candidates are never persisted in the attempt record')

  const conflict = await ledger.beginAttempt({
    taskId: 'role-oracle', requestId: 'req-shared', parentId: 'parent-1', role: 'oracle',
    includeState: true, identityTaskIds: ['role-explorer', 'role-fixer'],
  })
  assert.deepEqual(conflict, {
    ok: false,
    reason: 'identity-conflict',
    conflict: { taskId: 'role-explorer', role: 'explorer', attemptId: 'a1' },
    state: 'planned',
  })
  assert.equal(recordOf(storage, 'role-oracle'), undefined, 'the conflicting role writes no record')
  assert.deepEqual(recordOf(storage, 'role-explorer'), before, 'the prior role record is neither mutated nor migrated')

  const tooMany = Array.from({ length: MAX_IDENTITY_TASK_IDS + 1 }, (_, index) => 'peer-' + index)
  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'role-bounded', requestId: 'req-bounded', role: 'fixer', identityTaskIds: tooMany,
  }), { ok: false, reason: 'invalid' })
  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'role-bounded', requestId: 'req-bounded', role: 'fixer', identityTaskIds: ['valid-peer', 42],
  }), { ok: false, reason: 'invalid' })
  assert.equal(recordOf(storage, 'role-bounded'), undefined)
  const maxPeers = Array.from({ length: MAX_IDENTITY_TASK_IDS }, (_, index) => 'peer-limit-' + index)
  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'role-bounded', requestId: 'req-bounded', role: 'fixer', identityTaskIds: maxPeers,
  }), { ok: true, attemptId: 'a1' })
  await ledger.close()
})

test('identityTaskIds begin fence serializes different roles sharing one request identity', async () => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  const [first, second] = await Promise.all([
    ledger.beginAttempt({
      taskId: 'role-first', requestId: 'req-race', parentId: 'parent-1', role: 'explorer',
      includeState: true, identityTaskIds: ['role-second'],
    }),
    ledger.beginAttempt({
      taskId: 'role-second', requestId: 'req-race', parentId: 'parent-1', role: 'oracle',
      includeState: true, identityTaskIds: ['role-first'],
    }),
  ])
  assert.equal([first, second].filter(result => result.ok).length, 1, JSON.stringify([first, second]))
  const loser = first.ok ? second : first
  const winnerTaskId = first.ok ? 'role-first' : 'role-second'
  const winnerRole = first.ok ? 'explorer' : 'oracle'
  assert.deepEqual(loser, {
    ok: false,
    reason: 'identity-conflict',
    conflict: { taskId: winnerTaskId, role: winnerRole, attemptId: 'a1' },
    state: 'planned',
  })
  assert.equal(recordOf(storage, 'role-first' === winnerTaskId ? 'role-second' : 'role-first'), undefined)
  await ledger.close()
})

test('identity fence refuses before awaiting when a peer task id is already inside an issued delete', async () => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 1 })
  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'peer-old', requestId: 'req-shared', parentId: 'parent-1', role: 'explorer',
  }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'peer-old', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({ taskId: 'peer-old', attemptId: 'a1', state: 'dispatched', childId: 'child-peer-old' }), true)
  assert.equal(await ledger.observe({ taskId: 'peer-old', attemptId: 'a1', state: 'succeeded' }), true)

  const entered = deferredPromise()
  const gate = deferredPromise()
  let gateResolved = false
  const releaseGate = () => {
    if (gateResolved) return
    gateResolved = true
    gate.resolve()
  }
  storage.control.beforeDelete = () => {
    entered.resolve()
    return gate.promise
  }
  const secondJudge = ledger.judgeOnce({ taskId: 'retention-new', revision: 1 }, async () => ({ ok: true, effort: 'high' }))
  await entered.promise
  let raced
  try {
    raced = await Promise.race([
      ledger.beginAttempt({
        taskId: 'peer-new', requestId: 'req-shared', parentId: 'parent-1', role: 'oracle',
        includeState: true, identityTaskIds: ['peer-old'],
      }),
      new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), 100)),
    ])
    assert.deepEqual(raced, { ok: false, reason: 'persistence' })
    assert.equal(recordOf(storage, 'peer-new'), undefined, 'no fresh record is written while the peer delete is issued')
    releaseGate()
    assert.deepEqual(await secondJudge, { ok: true, effort: 'high' })
    assert.equal(recordOf(storage, 'peer-old'), undefined)
  } finally {
    releaseGate()
    await secondJudge
    await ledger.close()
  }
})

test('success requires a real startup record and pre-dispatch failures never fabricate attempt.terminal evidence', async () => {
  const storage = createStorage()
  const events = []
  const ledger = createTaskLedger(ctxFor(storage), { recordEvent: event => events.push(event) })
  const taskId = 'task-pre'

  assert.deepEqual(await ledger.beginAttempt({ taskId, requestId: 'r1' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'running' }), false)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'succeeded', childId: 'forged-child' }), false)
  assert.equal(recordOf(storage, taskId).attempts[0].state, 'planned')
  assert.equal(events.filter(event => event.type === 'attempt.terminal').length, 0)

  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'failed', reason: 'spawn-failed' }), true)
  assert.equal(recordOf(storage, taskId).attempts[0].state, 'failed')
  assert.equal(recordOf(storage, taskId).attempts[0].childId, undefined)
  assert.equal(events.filter(event => event.type === 'attempt.terminal').length, 0)
  const gates = events.filter(event => event.type === 'dispatch.gated')
  assert.equal(gates.length, 1)
  assert.equal('childId' in gates[0], false)
  assert.deepEqual(withoutAt(gates[0]), {
    type: 'dispatch.gated',
    taskId,
    attemptId: 'a1',
    state: 'failed',
    reason: 'spawn-failed',
  })
  assert.deepEqual(await ledger.beginAttempt({ taskId, requestId: 'r1', retry: true }), {
    ok: true,
    attemptId: 'a2',
  })
  assert.equal(await ledger.observe({ taskId, attemptId: 'a2', state: 'running', childId: 'child-skip' }), false)
  assert.equal(recordOf(storage, taskId).attempts[1].state, 'planned')

  assert.equal(await ledger.observe({ taskId, attemptId: 'a2', state: 'dispatched', childId: 'child-real' }), true)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a2', state: 'succeeded' }), true)
  const terminal = events.filter(event => event.type === 'attempt.terminal')
  assert.equal(terminal.length, 1)
  assert.deepEqual(withoutAt(terminal[0]), {
    type: 'attempt.terminal',
    taskId,
    attemptId: 'a2',
    state: 'succeeded',
    childId: 'child-real',
  })

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-pre-cancel', requestId: 'rc' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-pre-cancel', attemptId: 'a1', state: 'cancelled' }), true)
  assert.equal(recordOf(storage, 'task-pre-cancel').attempts[0].reason, 'cancelled-before-dispatch')
  assert.equal(recordOf(storage, 'task-pre-cancel').attempts[0].childId, undefined)
  const cancelGate = events.filter(event => event.type === 'dispatch.gated').at(-1)
  assert.deepEqual(withoutAt(cancelGate), {
    type: 'dispatch.gated',
    taskId: 'task-pre-cancel',
    attemptId: 'a1',
    state: 'cancelled',
    reason: 'cancelled-before-dispatch',
  })
  assert.equal(events.filter(event => event.type === 'attempt.terminal').length, 1)
  await ledger.close()
})

test('attempt ids are isolated per task across restarts and requestId replay scans every historical attempt', async () => {
  const medium = createMedium()
  const storage = createStorage(medium)
  const ledger = createTaskLedger(ctxFor(storage))
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-A', requestId: 'rA' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-A', attemptId: 'a1', state: 'dispatched', childId: 'child-A' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-A', attemptId: 'a1', state: 'failed', reason: 'boom' }), true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-C', requestId: 'r1' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-C', attemptId: 'a1', state: 'dispatched', childId: 'child-C1' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-C', attemptId: 'a1', state: 'succeeded' }), true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-C', requestId: 'r2', continuation: true }), {
    ok: true,
    attemptId: 'a2',
  })
  assert.equal(await ledger.observe({ taskId: 'task-C', attemptId: 'a2', state: 'dispatched', childId: 'child-C2' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-C', attemptId: 'a2', state: 'succeeded' }), true)
  await ledger.close()

  const next = createStorage(medium)
  const reopened = createTaskLedger(ctxFor(next))
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-B', requestId: 'rB' }), { ok: true, attemptId: 'a1' })
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-A', requestId: 'rA', retry: true }), {
    ok: false,
    reason: 'retry-denied',
  })
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-C', requestId: 'r1' }), {
    ok: false,
    reason: 'duplicate',
  })
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-C', requestId: 'r1', continuation: true }), {
    ok: false,
    reason: 'duplicate',
  })
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-C', requestId: 'r1', retry: true }), {
    ok: false,
    reason: 'retry-denied',
  })
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-C', requestId: 'r2' }), {
    ok: false,
    reason: 'duplicate',
  })
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-C', requestId: 'r3', continuation: true }), {
    ok: true,
    attemptId: 'a3',
  })
  await reopened.close()
})

test('missing storage service degrades to explicitly marked memory mode; close is idempotent and releases the singleton', async () => {
  const ctx = {}
  const events = []
  const ledger = createTaskLedger(ctx, { recordEvent: event => events.push(event) })
  assert.equal(ledger.mode, 'memory')
  assert.equal(ledger.degraded, true)
  assert.equal(ledger.failed, false)
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'mem-task', revision: 1 }, async () => ({ ok: true, effort: 'low' })), {
    ok: true,
    effort: 'low',
  })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'mem-task', requestId: 'r1' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'mem-task', attemptId: 'a1', state: 'admitted' }), true)
  assert.ok(events.some(event => event.type === 'auto.judge.used'))
  assert.ok(events.some(event => event.type === 'task.recorded'))
  await ledger.close()
  await ledger.close()
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'mem-task', revision: 1 }, async () => ({ ok: true, effort: 'high' })), {
    ok: false,
    reason: 'closed',
  })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'mem-task', requestId: 'r2' }), { ok: false, reason: 'closed' })
  assert.equal(await ledger.observe({ taskId: 'mem-task', attemptId: 'a1', state: 'running' }), false)

  const again = createTaskLedger(ctx, { recordEvent: () => {} })
  assert.notEqual(again, ledger)
  assert.deepEqual(await again.judgeOnce({ taskId: 'mem-task', revision: 2 }, async () => ({ ok: true, effort: 'high' })), {
    ok: true,
    effort: 'high',
  })
  await again.close()
})

test('a corrupt stored record rejects open and fails closed; recordEvent failures are contained', async () => {
  const medium = createMedium()
  seed(medium, 'task-bad', {
    schema: 1,
    taskId: 'task-bad',
    attemptSeq: 0,
    attempts: [],
    judgement: { status: 'done', outcome: { ok: true, effort: 42 } },
  })
  const storage = createStorage(medium)
  const ledger = createTaskLedger(ctxFor(storage))
  let calls = 0
  const judged = await ledger.judgeOnce({ taskId: 'task-clean', revision: 1 }, async () => {
    calls += 1
    return { ok: true, effort: 'high' }
  })
  assert.deepEqual(judged, { ok: false, reason: 'storage-unavailable' })
  assert.equal(calls, 0)
  assert.equal(ledger.failed, true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-clean', requestId: 'r1' }), {
    ok: false,
    reason: 'storage-unavailable',
  })
  assert.equal(await ledger.observe({ taskId: 'task-clean', attemptId: 'a1', state: 'admitted' }), false)
  await ledger.close()

  const sinkStorage = createStorage()
  const sink = createTaskLedger(ctxFor(sinkStorage), {
    recordEvent() {
      throw new Error('sink failed')
    },
  })
  assert.deepEqual(await sink.beginAttempt({ taskId: 'task-sink', requestId: 'r1' }), { ok: true, attemptId: 'a1' })
  assert.equal(await sink.observe({ taskId: 'task-sink', attemptId: 'a1', state: 'admitted' }), true)
  assert.deepEqual(await sink.judgeOnce({ taskId: 'task-sink', revision: 1 }, async () => ({ ok: true, effort: 'low' })), {
    ok: true,
    effort: 'low',
  })
  await sink.close()
})

test('listeners added after singleton creation receive ledger events, and close drains a committed write', async () => {
  const storage = createStorage()
  const firstEvents = []
  const secondEvents = []
  const first = createTaskLedger(ctxFor(storage), { recordEvent: event => firstEvents.push(event) })
  const second = createTaskLedger(ctxFor(storage), { recordEvent: event => secondEvents.push(event) })
  assert.equal(first, second)
  assert.deepEqual(await first.beginAttempt({ taskId: 'task-listen', requestId: 'r1' }), { ok: true, attemptId: 'a1' })
  assert.equal(firstEvents.filter(event => event.type === 'task.recorded').length, 1)
  assert.equal(secondEvents.filter(event => event.type === 'task.recorded').length, 1)
  await first.close()
  assert.equal(storage.facility.get(DOMAIN), undefined)
  assert.equal(getTaskLedger(ctxFor(storage)), undefined)
})

test('storageDomain is resolved through ctx.get when available, without touching a throwing direct property or downgrading', async () => {
  const storage = createStorage()
  let directReads = 0
  const ctx = {
    get(name) {
      assert.equal(name, 'storageDomain')
      return storage.facility
    },
    get storageDomain() {
      directReads += 1
      throw new Error('service access requires inject')
    },
  }
  const ledger = createTaskLedger(ctx, { recordEvent: () => {} })
  assert.equal(ledger.mode, 'persistent')
  assert.equal(ledger.degraded, false)
  assert.equal(getTaskLedger(ctx), ledger)
  assert.equal(getTaskLedger(ctxFor(storage)), ledger)
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'task-get', revision: 1 }, async () => ({ ok: true, effort: 'high' })), {
    ok: true,
    effort: 'high',
  })
  assert.equal(directReads, 0)
  await ledger.close()

  let absentDirect = 0
  const absent = {
    get() {
      return undefined
    },
    get storageDomain() {
      absentDirect += 1
      throw new Error('service access requires inject')
    },
  }
  const memory = createTaskLedger(absent)
  assert.equal(memory.mode, 'memory')
  assert.equal(memory.degraded, true)
  assert.equal(absentDirect, 0)
  assert.equal(await memory.observe({ taskId: 'x', attemptId: 'a1', state: 'admitted' }), false)
  await memory.close()
})

test('private progress facts follow persisted attempt writes while public diagnostics stay unchanged', async () => {
  const storage = createStorage()
  const publicEvents = []
  const progressEvents = []
  const ledger = createTaskLedger(ctxFor(storage), {
    recordEvent: event => publicEvents.push(event),
    onProgress: event => progressEvents.push(event),
  })
  const taskId = 'task-progress'
  const scopeSecret = 'C:/private/secret.ts'
  assert.deepEqual(await ledger.beginAttempt({
    taskId,
    requestId: 'req-1',
    parentId: 'parent-1',
    role: 'fixer',
    revision: 3,
    scopeKeys: [scopeSecret],
    stage: 'main',
  }), { ok: true, attemptId: 'a1' })
  assert.deepEqual(progressEvents, [{
    type: 'attempt.begin',
    taskId,
    attemptId: 'a1',
    attempt: 1,
    parentId: 'parent-1',
    role: 'fixer',
    retry: false,
    continuation: false,
  }])

  assert.deepEqual(await ledger.judgeOnce(
    { taskId, revision: 3, sessionId: 'parent-1' },
    async () => ({ ok: true, effort: 'high' }),
  ), { ok: true, effort: 'high' })
  assert.deepEqual(progressEvents.slice(1), [
    { type: 'attempt.judge', taskId, attemptId: 'a1', parentId: 'parent-1' },
    { type: 'attempt.judge-end', taskId, attemptId: 'a1', parentId: 'parent-1' },
  ])

  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'admitted' }), true)
  assert.deepEqual(progressEvents.at(-1), {
    type: 'attempt.state',
    taskId,
    attemptId: 'a1',
    attempt: 1,
    parentId: 'parent-1',
    role: 'fixer',
    state: 'admitted',
  })

  const childId = 'child-real-1'
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'dispatched', childId }), true)
  assert.deepEqual(progressEvents.at(-1), {
    type: 'attempt.state',
    taskId,
    attemptId: 'a1',
    attempt: 1,
    parentId: 'parent-1',
    role: 'fixer',
    state: 'dispatched',
    childId,
  })
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'running' }), true)
  assert.deepEqual(progressEvents.at(-1), {
    type: 'attempt.state',
    taskId,
    attemptId: 'a1',
    attempt: 1,
    parentId: 'parent-1',
    role: 'fixer',
    state: 'running',
    childId,
  })
  assert.equal(await ledger.observe({
    taskId, attemptId: 'a1', state: 'failed', childId, reason: 'child-error',
  }), true)
  assert.deepEqual(progressEvents.at(-1), {
    type: 'attempt.state',
    taskId,
    attemptId: 'a1',
    attempt: 1,
    parentId: 'parent-1',
    role: 'fixer',
    state: 'failed',
    childId,
    reason: 'child-error',
  })
  assert.equal(progressEvents.length, 7)

  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'failed', childId }), false)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a9', state: 'running' }), false)
  assert.equal(await ledger.observe({ taskId: 'task-missing', attemptId: 'a1', state: 'admitted' }), false)
  assert.equal(progressEvents.length, 7)

  for (const event of publicEvents) {
    assert.equal(Object.hasOwn(event, 'parentId'), false)
    assert.equal(Object.hasOwn(event, 'role'), false)
    assert.equal(Object.hasOwn(event, 'scopeKeys'), false)
  }
  assert.equal(JSON.stringify(publicEvents).includes('secret.ts'), false)
  assert.equal(JSON.stringify(progressEvents).includes('secret.ts'), false)
  await ledger.close()
})

test('private progress failures, gate refusals and reopen facts are emitted without raw errors', async () => {
  const storage = createStorage()
  const progressEvents = []
  const ledger = createTaskLedger(ctxFor(storage), { onProgress: event => progressEvents.push(event) })
  storage.control.failPutAfter = 0
  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'task-persist', requestId: 'r1', parentId: 'p2', role: 'fixer',
  }), { ok: false, reason: 'persistence' })
  assert.deepEqual(progressEvents, [{
    type: 'attempt.gate', taskId: 'task-persist', parentId: 'p2', role: 'fixer',
    reason: 'persistence', nextAttempt: 1,
  }])
  assert.equal(ledger.failed, false)
  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'task-persist', requestId: 'r1', parentId: 'p2', role: 'fixer',
  }), { ok: true, attemptId: 'a1' })
  assert.deepEqual(progressEvents.slice(1), [{
    type: 'attempt.begin', taskId: 'task-persist', attemptId: 'a1', attempt: 1,
    parentId: 'p2', role: 'fixer', retry: false, continuation: false,
  }])
  await ledger.close()

  const noChildStorage = createStorage()
  const noChildEvents = []
  const noChildLedger = createTaskLedger(ctxFor(noChildStorage), {
    onProgress: event => noChildEvents.push(event),
  })
  assert.deepEqual(await noChildLedger.beginAttempt({
    taskId: 'task-write', requestId: 'r1', parentId: 'p1', role: 'fixer',
  }), { ok: true, attemptId: 'a1' })
  noChildStorage.control.failPutAfter = 0
  assert.equal(await noChildLedger.observe({ taskId: 'task-write', attemptId: 'a1', state: 'admitted' }), false)
  assert.deepEqual(noChildEvents.at(-1), {
    type: 'attempt.write-failure',
    taskId: 'task-write',
    attemptId: 'a1',
    attempt: 1,
    parentId: 'p1',
    role: 'fixer',
    state: 'admitted',
    cause: 'persistence',
  })
  await noChildLedger.close()

  const childStorage = createStorage()
  const childEvents = []
  const childLedger = createTaskLedger(ctxFor(childStorage), {
    onProgress: event => childEvents.push(event),
  })
  assert.deepEqual(await childLedger.beginAttempt({
    taskId: 'task-write-child', requestId: 'r1', parentId: 'p1', role: 'fixer',
  }), { ok: true, attemptId: 'a1' })
  assert.equal(await childLedger.observe({ taskId: 'task-write-child', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await childLedger.observe({
    taskId: 'task-write-child', attemptId: 'a1', state: 'dispatched', childId: 'child-w',
  }), true)
  childStorage.control.failPutAfter = 0
  assert.equal(await childLedger.observe({ taskId: 'task-write-child', attemptId: 'a1', state: 'running' }), false)
  assert.deepEqual(childEvents.at(-1), {
    type: 'attempt.write-failure',
    taskId: 'task-write-child',
    attemptId: 'a1',
    attempt: 1,
    parentId: 'p1',
    role: 'fixer',
    state: 'running',
    childId: 'child-w',
    cause: 'persistence',
  })
  await childLedger.close()

  const duplicateStorage = createStorage()
  const duplicateEvents = []
  const duplicateLedger = createTaskLedger(ctxFor(duplicateStorage), {
    onProgress: event => duplicateEvents.push(event),
  })
  assert.deepEqual(await duplicateLedger.beginAttempt({
    taskId: 'task-dup', requestId: 'r1', parentId: 'p1', role: 'fixer',
  }), { ok: true, attemptId: 'a1' })
  assert.equal(await duplicateLedger.observe({ taskId: 'task-dup', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await duplicateLedger.observe({
    taskId: 'task-dup', attemptId: 'a1', state: 'dispatched', childId: 'child-d',
  }), true)
  assert.equal(await duplicateLedger.observe({
    taskId: 'task-dup', attemptId: 'a1', state: 'failed', childId: 'child-d', reason: 'child-error',
  }), true)
  duplicateEvents.length = 0
  assert.deepEqual(await duplicateLedger.beginAttempt({
    taskId: 'task-dup', requestId: 'r1', parentId: 'p1', role: 'fixer',
  }), { ok: false, reason: 'duplicate' })
  assert.deepEqual(duplicateEvents, [{
    type: 'attempt.gate',
    taskId: 'task-dup',
    parentId: 'p1',
    role: 'fixer',
    reason: 'duplicate',
    attempt: 1,
    state: 'failed',
    lastReason: 'child-error',
  }])
  await duplicateLedger.close()

  const medium = createMedium()
  const firstStorage = createStorage(medium)
  const first = createTaskLedger(ctxFor(firstStorage), {})
  assert.deepEqual(await first.beginAttempt({
    taskId: 'task-reopen', requestId: 'r1', parentId: 'p1', role: 'explorer', revision: 1,
  }), { ok: true, attemptId: 'a1' })
  assert.equal(await first.observe({ taskId: 'task-reopen', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await first.observe({
    taskId: 'task-reopen', attemptId: 'a1', state: 'dispatched', childId: 'child-r',
  }), true)
  assert.equal(await first.observe({ taskId: 'task-reopen', attemptId: 'a1', state: 'running' }), true)
  await first.close()

  const reopenedStorage = createStorage(medium)
  const reopenedEvents = []
  const reopened = createTaskLedger(ctxFor(reopenedStorage), {
    onProgress: event => reopenedEvents.push(event),
  })
  assert.deepEqual(await reopened.beginAttempt({
    taskId: 'task-reopen', requestId: 'r2', parentId: 'other-parent', role: 'oracle',
  }), { ok: false, reason: 'unreconciled' })
  assert.deepEqual(reopenedEvents, [{
    type: 'attempt.gate',
    taskId: 'task-reopen',
    parentId: 'p1',
    role: 'explorer',
    reason: 'unreconciled',
    attemptId: 'a1',
    attempt: 1,
    state: 'running',
  }])
  await reopened.close()
})

test('throwing or rejecting private progress listeners never alter ledger results', async () => {
  const storage = createStorage()
  const publicEvents = []
  const progressEvents = []
  let mode = 'throw'
  const ledger = createTaskLedger(ctxFor(storage), {
    recordEvent: event => publicEvents.push(event),
    onProgress(event) {
      progressEvents.push(event)
      if (mode === 'throw') throw new Error('SECRET_PROGRESS_SINK')
      if (mode === 'reject') return Promise.reject(new Error('SECRET_PROGRESS_SINK'))
      return undefined
    },
  })
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    assert.deepEqual(await ledger.beginAttempt({
      taskId: 'task-sink', requestId: 'r1', parentId: 'p1', role: 'fixer',
    }), { ok: true, attemptId: 'a1' })
    mode = 'reject'
    assert.equal(await ledger.observe({ taskId: 'task-sink', attemptId: 'a1', state: 'admitted' }), true)
    mode = 'throw'
    assert.deepEqual(await ledger.judgeOnce(
      { taskId: 'task-sink', revision: 1, sessionId: 'p1' },
      async () => ({ ok: true, effort: 'low' }),
    ), { ok: true, effort: 'low' })
    assert.equal(await ledger.observe({
      taskId: 'task-sink', attemptId: 'a1', state: 'dispatched', childId: 'child-s',
    }), true)
    mode = 'reject'
    assert.equal(await ledger.observe({ taskId: 'task-sink', attemptId: 'a1', state: 'succeeded' }), true)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
  assert.equal(progressEvents.length, 6)
  assert.equal(publicEvents.filter(event => event.type === 'task.recorded').length, 1)
  assert.equal(publicEvents.filter(event => event.type === 'auto.judge.used').length, 1)
  assert.equal(JSON.stringify(progressEvents).includes('SECRET_PROGRESS_SINK'), false)
  assert.throws(() => createTaskLedger(ctxFor(storage), { onProgress: 'nope' }), TypeError)
  await ledger.close()
})

test('private judgement end facts follow the persisted outcome and propagate judge errors', async () => {
  const storage = createStorage()
  const progressEvents = []
  const publicEvents = []
  const judgementAtEnd = new Map()
  const ledger = createTaskLedger(ctxFor(storage), {
    recordEvent: event => publicEvents.push(event),
    onProgress(event) {
      progressEvents.push(event)
      if (event.type === 'attempt.judge-end') {
        judgementAtEnd.set(event.taskId, recordOf(storage, event.taskId)?.judgement?.status)
      }
    },
  })
  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'judge-end-ok', requestId: 'r1', parentId: 'p1', role: 'fixer',
  }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'judge-end-ok', attemptId: 'a1', state: 'admitted' }), true)

  let started
  const startedPromise = new Promise(resolve => { started = resolve })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const pending = ledger.judgeOnce({ taskId: 'judge-end-ok', revision: 2 }, async () => {
    started()
    await gate
    return { ok: true, effort: 'low' }
  })
  await startedPromise
  assert.equal(progressEvents.at(-1).type, 'attempt.judge')
  assert.equal(progressEvents.some(event => event.type === 'attempt.judge-end'), false)
  release()
  assert.deepEqual(await pending, { ok: true, effort: 'low' })
  assert.deepEqual(progressEvents.at(-1), {
    type: 'attempt.judge-end', taskId: 'judge-end-ok', attemptId: 'a1', parentId: 'p1',
  })
  assert.equal(judgementAtEnd.get('judge-end-ok'), 'done')

  const cachedBefore = progressEvents.length
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'judge-end-ok', revision: 3 }, async () => {
    throw new Error('cached judge must not run')
  }), { ok: true, effort: 'low' })
  assert.equal(progressEvents.length, cachedBefore, 'a cached judgement emits no private judge facts')

  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'judge-end-throw', requestId: 'r2', parentId: 'p1', role: 'fixer',
  }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'judge-end-throw', attemptId: 'a1', state: 'admitted' }), true)
  await assert.rejects(ledger.judgeOnce({ taskId: 'judge-end-throw', revision: 2 }, async () => {
    throw new Error('judge exploded')
  }), /judge exploded/)
  assert.deepEqual(progressEvents.at(-1), {
    type: 'attempt.judge-end', taskId: 'judge-end-throw', attemptId: 'a1', parentId: 'p1',
  })
  assert.equal(judgementAtEnd.get('judge-end-throw'), 'failed')
  assert.equal(JSON.stringify(progressEvents).includes('judge exploded'), false)
  assert.equal(publicEvents.filter(event => event.type === 'auto.judge.used'
    && event.taskId === 'judge-end-ok').length, 1)
  assert.equal(publicEvents.filter(event => event.type === 'auto.judge.used'
    && event.taskId === 'judge-end-throw').length, 1)
  await ledger.close()
})

test('an unreconciled gate never attaches a persisted attempt without identity to the refused request', async () => {
  const storage = createStorage()
  const events = []
  const ledger = createTaskLedger(ctxFor(storage), { onProgress: event => events.push(event) })
  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'no-identity', requestId: 'r1',
  }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'no-identity', attemptId: 'a1', state: 'unreconciled' }), true)
  events.length = 0
  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'no-identity', requestId: 'r2', parentId: 'refused-parent', role: 'oracle',
  }), { ok: false, reason: 'unreconciled' })
  assert.deepEqual(events, [{
    type: 'attempt.gate',
    taskId: 'no-identity',
    reason: 'unreconciled',
    attemptId: 'a1',
    attempt: 1,
    state: 'unreconciled',
  }])
  await ledger.close()
})

function deferredPromise() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('a slow ledger put for one task does not block another task\'s writes', async () => {
  const storage = createStorage()
  const entered = deferredPromise()
  const gate = deferredPromise()
  let held = false
  storage.control.beforePut = (key) => {
    if (!held && key === 'task-slow') {
      held = true
      entered.resolve()
      return gate.promise
    }
    return undefined
  }
  const ledger = createTaskLedger(ctxFor(storage), { recordEvent: () => {} })
  const slow = ledger.beginAttempt({ taskId: 'task-slow', requestId: 'r-slow', revision: 1 })
  await entered.promise
  let fast
  const raced = await Promise.race([
    ledger.beginAttempt({ taskId: 'task-fast', requestId: 'r-fast', revision: 1 })
      .then(value => { fast = value; return 'done' }),
    new Promise(resolve => { setTimeout(() => resolve('blocked'), 250) }),
  ])
  gate.resolve()
  assert.equal(raced, 'done', 'unrelated task was blocked behind a slow per-task write')
  assert.deepEqual(fast, { ok: true, attemptId: 'a1' })
  assert.deepEqual(await slow, { ok: true, attemptId: 'a1' })
  assert.equal(recordOf(storage, 'task-fast').attemptSeq, 1)
  assert.equal(recordOf(storage, 'task-slow').attemptSeq, 1)
  await ledger.close()
})

test('a task accepts a bounded number of attempts and then refuses conservatively', async () => {
  const ledger = createTaskLedger({})
  const taskId = 'task-attempt-cap'
  const requestId = 'r-cap'
  assert.deepEqual(await ledger.beginAttempt({ taskId, requestId }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'failed' }), true)
  for (let index = 2; index <= MAX_ATTEMPTS_PER_TASK; index += 1) {
    const attemptId = `a${index}`
    assert.deepEqual(await ledger.beginAttempt({ taskId, requestId, retry: true }), { ok: true, attemptId })
    assert.equal(await ledger.observe({ taskId, attemptId, state: 'failed' }), true)
  }
  assert.deepEqual(await ledger.beginAttempt({ taskId, requestId, retry: true }), {
    ok: false, reason: 'attempt-limit',
  })
  await ledger.close()
})

test('same-process failed-attempt retry memory is bounded and evicts oldest conservatively', async () => {
  const ledger = createTaskLedger({})
  for (let index = 0; index <= MAX_LOCAL_FAILED_TASKS; index += 1) {
    const taskId = `task-fail-${index}`
    const requestId = `r-${index}`
    assert.deepEqual(await ledger.beginAttempt({ taskId, requestId }), { ok: true, attemptId: 'a1' })
    assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'failed' }), true)
  }
  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'task-fail-0', requestId: 'r-0', retry: true,
  }), { ok: false, reason: 'retry-denied' })
  const latestTask = `task-fail-${MAX_LOCAL_FAILED_TASKS}`
  assert.deepEqual(await ledger.beginAttempt({
    taskId: latestTask, requestId: `r-${MAX_LOCAL_FAILED_TASKS}`, retry: true,
  }), { ok: true, attemptId: 'a2' })
  await ledger.close()
})

test('the ledger opens its domain with the per-record layout', async () => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'layout-task', revision: 1 }, async () => ({
    ok: true, effort: 'low',
  })), { ok: true, effort: 'low' })
  assert.deepEqual(storage.control.opens, [{
    name: TASK_LEDGER_DOMAIN,
    version: 1,
    layout: 'per-record',
  }])
  await ledger.close()
})

test('unsafe, overlong, and ordinary taskIds map to deterministic host-safe keys and round-trip across restart', async () => {
  const medium = createMedium()
  const storage = createStorage(medium)
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 0 })
  const unsafe = 'task/with: unsafe\\id 雪'
  const longSafe = 'z'.repeat(300)
  const ordinary = 'task-safe_01'
  const keyFor = taskId => `t_${createHash('sha256').update(taskId).digest('hex')}`
  const unsafeKey = keyFor(unsafe)
  const longKey = keyFor(longSafe)
  assert.match(unsafeKey, /^t_[0-9a-f]{64}$/)
  assert.match(longKey, /^t_[0-9a-f]{64}$/)

  assert.deepEqual(await ledger.beginAttempt({ taskId: unsafe, requestId: 'r/unsafe:1' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: unsafe, attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({
    taskId: unsafe, attemptId: 'a1', state: 'dispatched', childId: 'child:unsafe/1',
  }), true)
  assert.equal(await ledger.observe({ taskId: unsafe, attemptId: 'a1', state: 'succeeded' }), true)
  assert.deepEqual(await ledger.judgeOnce({ taskId: unsafe, revision: 2 }, async () => ({
    ok: true, effort: 'high',
  })), { ok: true, effort: 'high' })
  assert.deepEqual(await ledger.judgeOnce({ taskId: ordinary, revision: 1 }, async () => ({
    ok: false, reason: 'timeout',
  })), { ok: false, reason: 'timeout' })
  assert.deepEqual(await ledger.judgeOnce({ taskId: longSafe, revision: 1 }, async () => ({
    ok: true, effort: 'low',
  })), { ok: true, effort: 'low' })

  const table = storage.facility.get(DOMAIN).table(TABLE)
  const keys = [...table.keys()]
  assert.deepEqual(keys.slice().sort(), [ordinary, unsafeKey, longKey].sort())
  assert.equal(table.get(unsafe), undefined, 'unsafe raw taskId is never used as a key')
  assert.equal(table.get(longSafe), undefined, 'overlong safe text is hashed instead of becoming a file name')
  assert.equal(table.get(ordinary).taskId, ordinary, 'short safe taskIds keep the legacy raw key')
  const storedUnsafe = table.get(unsafeKey)
  assert.equal(storedUnsafe.taskId, unsafe, 'record preserves the original taskId')
  assert.equal(storedUnsafe.attemptSeq, 1)
  assert.equal(storedUnsafe.attempts[0].state, 'succeeded')
  assert.equal(storedUnsafe.attempts[0].childId, 'child:unsafe/1')
  assert.deepEqual(storedUnsafe.judgement, {
    status: 'done', revision: 2, outcome: { ok: true, effort: 'high' },
  })
  assert.equal(table.get(longKey).taskId, longSafe)
  assert.equal(table.get(ordinary).judgement.status, 'done')
  for (const key of keys) assert.match(key, /^[A-Za-z0-9_-]+$/)
  await ledger.close()

  const next = createStorage(medium)
  const reopened = createTaskLedger(ctxFor(next), { maxRetainedTasks: 0 })
  let calls = 0
  const forbiddenJudge = async () => {
    calls += 1
    throw new Error('cached judgement must not be recomputed')
  }
  assert.deepEqual(await reopened.judgeOnce({ taskId: unsafe, revision: 9 }, forbiddenJudge), {
    ok: true, effort: 'high',
  })
  assert.deepEqual(await reopened.judgeOnce({ taskId: ordinary, revision: 9 }, forbiddenJudge), {
    ok: false, reason: 'timeout',
  })
  assert.deepEqual(await reopened.judgeOnce({ taskId: longSafe, revision: 9 }, forbiddenJudge), {
    ok: true, effort: 'low',
  })
  assert.equal(calls, 0)
  assert.deepEqual(await reopened.beginAttempt({
    taskId: unsafe, requestId: 'r-cont', continuation: true,
  }), { ok: true, attemptId: 'a2' })
  const continued = recordOf(next, unsafeKey)
  assert.equal(continued.taskId, unsafe)
  assert.equal(continued.attemptSeq, 2)
  assert.equal(continued.attempts[0].state, 'succeeded')
  assert.equal(continued.attempts[1].state, 'planned')
  assert.deepEqual([...next.facility.get(DOMAIN).table(TABLE).keys()].sort(), [ordinary, unsafeKey, longKey].sort())
  await reopened.close()
})

test('maxRetainedTasks defaults to 2048, rejects invalid values, and zero disables cleanup', async () => {
  assert.equal(MAX_RETAINED_TASKS, 2048)
  for (const invalid of [-1, 1.5, NaN, Infinity, '2', null]) {
    assert.throws(() => createTaskLedger({}, { maxRetainedTasks: invalid }), TypeError)
  }
  const ledger = createTaskLedger({}, { maxRetainedTasks: 0 })
  for (const taskId of ['zero-1', 'zero-2', 'zero-3']) {
    assert.deepEqual(await ledger.judgeOnce({ taskId, revision: 1 }, async () => ({
      ok: true, effort: 'low',
    })), { ok: true, effort: 'low' })
  }
  let calls = 0
  for (const taskId of ['zero-1', 'zero-2', 'zero-3']) {
    assert.deepEqual(await ledger.judgeOnce({ taskId, revision: 2 }, async () => {
      calls += 1
      return { ok: true, effort: 'high' }
    }), { ok: true, effort: 'low' })
  }
  assert.equal(calls, 0, 'zero keeps every completed record so all judgements stay cached')
  await ledger.close()
})

test('memory mode retention uses the in-memory table delete path', async () => {
  const ledger = createTaskLedger({}, { maxRetainedTasks: 1 })
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'mem-1', revision: 1 }, async () => ({
    ok: true, effort: 'low',
  })), { ok: true, effort: 'low' })
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'mem-2', revision: 1 }, async () => ({
    ok: true, effort: 'high',
  })), { ok: true, effort: 'high' })
  let calls = 0
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'mem-2', revision: 2 }, async () => {
    calls += 1
    return { ok: false, reason: 'timeout' }
  }), { ok: true, effort: 'high' })
  assert.equal(calls, 0, 'newest completed record is retained')
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'mem-1', revision: 2 }, async () => {
    calls += 1
    return { ok: false, reason: 'rerun' }
  }), { ok: false, reason: 'rerun' })
  assert.equal(calls, 1, 'oldest completed record was deleted from memory')
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'mem-1', revision: 3 }, async () => {
    calls += 1
    return { ok: true, effort: 'high' }
  }), { ok: false, reason: 'rerun' })
  assert.equal(calls, 1)
  await ledger.close()
})

test('bounded retention deletes oldest completed records and preserves active, unreconciled, and retryable failed tasks', async () => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 2 })

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'active-task', requestId: 'r-active' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'active-task', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({
    taskId: 'active-task', attemptId: 'a1', state: 'dispatched', childId: 'child-active',
  }), true)
  assert.equal(await ledger.observe({ taskId: 'active-task', attemptId: 'a1', state: 'running' }), true)

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'unreconciled-task', requestId: 'r-unrec' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'unreconciled-task', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({
    taskId: 'unreconciled-task', attemptId: 'a1', state: 'unreconciled',
  }), true)

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'planned-task', requestId: 'r-planned' }), {
    ok: true, attemptId: 'a1',
  })

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'retryable-failed', requestId: 'r-fail' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({
    taskId: 'retryable-failed', attemptId: 'a1', state: 'failed', reason: 'pre-dispatch',
  }), true)

  assert.deepEqual(await ledger.judgeOnce({ taskId: 'done-1', revision: 1 }, async () => ({
    ok: true, effort: 'high',
  })), { ok: true, effort: 'high' })
  assert.notEqual(recordOf(storage, 'done-1'), undefined)

  assert.deepEqual(await ledger.beginAttempt({ taskId: 'done-2', requestId: 'r-done-2' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'done-2', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({
    taskId: 'done-2', attemptId: 'a1', state: 'dispatched', childId: 'child-done-2',
  }), true)
  assert.equal(await ledger.observe({ taskId: 'done-2', attemptId: 'a1', state: 'succeeded' }), true)
  assert.notEqual(recordOf(storage, 'done-1'), undefined)
  assert.notEqual(recordOf(storage, 'done-2'), undefined)

  assert.deepEqual(await ledger.judgeOnce({ taskId: 'done-3', revision: 1 }, async () => ({
    ok: false, reason: 'SECRET invalid reason',
  })), { ok: false, reason: 'judge-invalid' })
  assert.equal(recordOf(storage, 'done-1'), undefined, 'oldest completed record was evicted')
  for (const taskId of ['done-2', 'done-3']) assert.notEqual(recordOf(storage, taskId), undefined)
  assert.deepEqual(storage.control.deleteCalls, ['done-1'])
  assert.equal(recordOf(storage, 'done-3').judgement.status, 'failed')

  assert.equal(recordOf(storage, 'active-task').attempts[0].state, 'running')
  assert.equal(recordOf(storage, 'unreconciled-task').attempts[0].state, 'unreconciled')
  assert.equal(recordOf(storage, 'planned-task').attempts[0].state, 'planned')
  assert.equal(recordOf(storage, 'retryable-failed').attempts[0].state, 'failed')

  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'done-2', requestId: 'r-done-2-next', continuation: true,
  }), { ok: true, attemptId: 'a2' })
  assert.equal(recordOf(storage, 'done-2').attempts[1].state, 'planned')

  assert.deepEqual(await ledger.judgeOnce({ taskId: 'done-4', revision: 1 }, async () => ({
    ok: true, effort: 'low',
  })), { ok: true, effort: 'low' })
  assert.notEqual(recordOf(storage, 'done-3'), undefined, 'active continuation freed a retention slot')
  assert.notEqual(recordOf(storage, 'done-4'), undefined)

  assert.deepEqual(await ledger.judgeOnce({ taskId: 'done-5', revision: 1 }, async () => ({
    ok: true, effort: 'low',
  })), { ok: true, effort: 'low' })
  assert.equal(recordOf(storage, 'done-3'), undefined, 'next overflow evicts the next-oldest completion')
  assert.notEqual(recordOf(storage, 'done-4'), undefined)
  assert.notEqual(recordOf(storage, 'done-5'), undefined)
  assert.equal(recordOf(storage, 'done-2').attemptSeq, 2, 'a task starting a new attempt is never deleted')
  assert.equal(recordOf(storage, 'done-2').attempts[1].state, 'planned')

  assert.deepEqual(await ledger.beginAttempt({
    taskId: 'retryable-failed', requestId: 'r-fail', retry: true,
  }), { ok: true, attemptId: 'a2' })
  assert.equal(recordOf(storage, 'retryable-failed').attempts[1].state, 'planned')

  assert.deepEqual(await ledger.judgeOnce({ taskId: 'done-6', revision: 1 }, async () => ({
    ok: true, effort: 'low',
  })), { ok: true, effort: 'low' })
  assert.equal(recordOf(storage, 'done-4'), undefined)
  assert.notEqual(recordOf(storage, 'done-5'), undefined)
  assert.notEqual(recordOf(storage, 'done-6'), undefined)
  assert.equal(recordOf(storage, 'active-task').attempts[0].state, 'running')
  assert.equal(recordOf(storage, 'unreconciled-task').attempts[0].state, 'unreconciled')
  assert.equal(recordOf(storage, 'planned-task').attempts[0].state, 'planned')
  assert.equal(recordOf(storage, 'retryable-failed').attemptSeq, 2)
  assert.equal(recordOf(storage, 'done-2').attemptSeq, 2)
  assert.deepEqual(storage.control.deleteCalls, ['done-1', 'done-3', 'done-4'])
  assert.equal(ledger.failed, false)
  await ledger.close()
})

test('reopening enforces maxRetainedTasks over recovered terminal records while keeping active ones', async () => {
  const medium = createMedium()
  const first = createStorage(medium)
  const ledger = createTaskLedger(ctxFor(first))

  assert.deepEqual(await ledger.judgeOnce({ taskId: 'rec-done-1', revision: 1 }, async () => ({
    ok: true, effort: 'low',
  })), { ok: true, effort: 'low' })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'rec-failed-1', requestId: 'r-f' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({
    taskId: 'rec-failed-1', attemptId: 'a1', state: 'failed', reason: 'pre-dispatch',
  }), true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'rec-active', requestId: 'r-a' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'rec-active', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({
    taskId: 'rec-active', attemptId: 'a1', state: 'dispatched', childId: 'child-rec-active',
  }), true)
  assert.equal(await ledger.observe({ taskId: 'rec-active', attemptId: 'a1', state: 'running' }), true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'rec-unreconciled', requestId: 'r-u' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'rec-unreconciled', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({
    taskId: 'rec-unreconciled', attemptId: 'a1', state: 'unreconciled',
  }), true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'rec-done-2', requestId: 'r-d2' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'rec-done-2', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({
    taskId: 'rec-done-2', attemptId: 'a1', state: 'dispatched', childId: 'child-rec-done-2',
  }), true)
  assert.equal(await ledger.observe({ taskId: 'rec-done-2', attemptId: 'a1', state: 'succeeded' }), true)
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'rec-judged-failed', revision: 1 }, async () => ({
    ok: false, reason: 'not a short code',
  })), { ok: false, reason: 'judge-invalid' })
  assert.equal(recordOf(first, 'rec-failed-1').attempts[0].state, 'failed')
  await ledger.close()

  const second = createStorage(medium)
  const reopened = createTaskLedger(ctxFor(second), { maxRetainedTasks: 2 })
  assert.deepEqual(await reopened.judgeOnce({ taskId: 'rec-trigger-new', revision: 1 }, async () => ({
    ok: true, effort: 'high',
  })), { ok: true, effort: 'high' })
  assert.deepEqual(second.control.deleteCalls, ['rec-done-1', 'rec-failed-1', 'rec-done-2'])
  assert.equal(recordOf(second, 'rec-done-1'), undefined)
  assert.equal(recordOf(second, 'rec-failed-1'), undefined, 'previous-process failures are no longer locally retryable')
  assert.equal(recordOf(second, 'rec-done-2'), undefined)
  assert.notEqual(recordOf(second, 'rec-judged-failed'), undefined)
  assert.equal(recordOf(second, 'rec-judged-failed').judgement.status, 'failed')
  assert.notEqual(recordOf(second, 'rec-trigger-new'), undefined)
  assert.equal(recordOf(second, 'rec-active').attempts[0].state, 'running')
  assert.equal(recordOf(second, 'rec-unreconciled').attempts[0].state, 'unreconciled')
  assert.equal(reopened.failed, false)
  await reopened.close()
})

test('missing table delete leaves retention best-effort without breaking primary results', async () => {
  const storage = createStorage()
  storage.control.omitDelete = true
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 1 })
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'nodelete-1', revision: 1 }, async () => ({
    ok: true, effort: 'low',
  })), { ok: true, effort: 'low' })
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'nodelete-2', revision: 1 }, async () => ({
    ok: true, effort: 'high',
  })), { ok: true, effort: 'high' })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'nodelete-active', requestId: 'r' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'nodelete-active', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({
    taskId: 'nodelete-active', attemptId: 'a1', state: 'dispatched', childId: 'child-nodelete',
  }), true)
  assert.equal(await ledger.observe({ taskId: 'nodelete-active', attemptId: 'a1', state: 'running' }), true)
  assert.notEqual(recordOf(storage, 'nodelete-1'), undefined)
  assert.notEqual(recordOf(storage, 'nodelete-2'), undefined)
  assert.equal(recordOf(storage, 'nodelete-active').attempts[0].state, 'running')
  assert.deepEqual(storage.control.deleteCalls, [])
  assert.equal(ledger.failed, false)
  assert.equal(ledger.mode, 'persistent')
  await ledger.close()
})

test('delete failures never falsify a successful observe and unknown-state or closed still classify conservatively', async (t) => {
  const timers = mockRetentionTimers(t)
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 1 })
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'del-1', revision: 1 }, async () => ({
    ok: true, effort: 'low',
  })), { ok: true, effort: 'low' })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'del-2', requestId: 'r-del-2' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'del-2', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({
    taskId: 'del-2', attemptId: 'a1', state: 'dispatched', childId: 'child-del-2',
  }), true)
  storage.control.failDeleteWith = new Error('delete temporarily failed')
  assert.equal(await ledger.observe({ taskId: 'del-2', attemptId: 'a1', state: 'succeeded' }), true)
  assert.equal(ledger.failed, false)
  assert.equal(recordOf(storage, 'del-2').attempts[0].state, 'succeeded')
  assert.notEqual(recordOf(storage, 'del-1'), undefined)
  assert.deepEqual(storage.control.deleteCalls, ['del-1'])

  storage.control.failDeleteWith = null
  assert.deepEqual(timers.delays(), [100])
  timers.fireOne()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(recordOf(storage, 'del-1'), undefined, 'retry recovers without any new primary request')
  assert.deepEqual(storage.control.deleteCalls, ['del-1', 'del-1'])
  assert.deepEqual(timers.delays(), [])
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'del-3', revision: 1 }, async () => ({
    ok: true, effort: 'high',
  })), { ok: true, effort: 'high' })
  assert.equal(recordOf(storage, 'del-2'), undefined)
  assert.notEqual(recordOf(storage, 'del-3'), undefined)
  assert.deepEqual(storage.control.deleteCalls, ['del-1', 'del-1', 'del-2'])
  assert.equal(ledger.failed, false)
  await ledger.close()

  const unknownStorage = createStorage()
  const unknownLedger = createTaskLedger(ctxFor(unknownStorage), { maxRetainedTasks: 1 })
  assert.deepEqual(await unknownLedger.judgeOnce({ taskId: 'unkdel-1', revision: 1 }, async () => ({
    ok: true, effort: 'low',
  })), { ok: true, effort: 'low' })
  unknownStorage.control.failDeleteWith = Object.assign(new Error('delete state unknown'), {
    code: 'unknown-state',
  })
  assert.deepEqual(await unknownLedger.judgeOnce({ taskId: 'unkdel-2', revision: 1 }, async () => ({
    ok: true, effort: 'high',
  })), { ok: true, effort: 'high' })
  assert.equal(unknownLedger.failed, true)
  assert.deepEqual(timers.delays(), [], 'unknown durable state is never retried')
  assert.notEqual(recordOf(unknownStorage, 'unkdel-1'), undefined)
  assert.equal(recordOf(unknownStorage, 'unkdel-2').judgement.status, 'done')
  unknownStorage.control.failDeleteWith = null
  assert.deepEqual(await unknownLedger.judgeOnce({ taskId: 'unkdel-3', revision: 1 }, async () => ({
    ok: true, effort: 'high',
  })), { ok: false, reason: 'persistence' })
  assert.equal(recordOf(unknownStorage, 'unkdel-3'), undefined)
  await unknownLedger.close()

  const closedStorage = createStorage()
  const closedLedger = createTaskLedger(ctxFor(closedStorage), { maxRetainedTasks: 1 })
  assert.deepEqual(await closedLedger.judgeOnce({ taskId: 'clsdel-1', revision: 1 }, async () => ({
    ok: true, effort: 'low',
  })), { ok: true, effort: 'low' })
  assert.deepEqual(await closedLedger.beginAttempt({ taskId: 'clsdel-2', requestId: 'r-clsdel-2' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await closedLedger.observe({ taskId: 'clsdel-2', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await closedLedger.observe({
    taskId: 'clsdel-2', attemptId: 'a1', state: 'dispatched', childId: 'child-clsdel-2',
  }), true)
  closedStorage.control.failDeleteWith = Object.assign(new Error('closed during delete'), {
    code: 'closed',
  })
  assert.equal(await closedLedger.observe({ taskId: 'clsdel-2', attemptId: 'a1', state: 'succeeded' }), true)
  assert.deepEqual(timers.delays(), [], 'a closed domain is never retried')
  assert.equal(closedStorage.control.deleteCalls.length, 1)
  assert.equal(recordOf(closedStorage, 'clsdel-2').attempts[0].state, 'succeeded')
  closedStorage.control.failDeleteWith = null
  assert.deepEqual(await closedLedger.judgeOnce({ taskId: 'clsdel-3', revision: 1 }, async () => ({
    ok: true, effort: 'high',
  })), { ok: false, reason: 'closed' })
  assert.equal(closedStorage.control.deleteCalls.length, 1)
  await closedLedger.close()
})

const retentionJudge = (ledger, taskId) => ledger.judgeOnce({ taskId }, () => ({ ok: true, effort: 'high' }))

test('retention retries transient reads before deleting and recovers without another request', async t => {
  const timers = mockRetentionTimers(t)
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 1 })
  t.after(() => ledger.close())
  await retentionJudge(ledger, 'read-old')
  storage.control.beforePut = (_, record) => {
    if (record.judgement.status === 'done') storage.control.rejectReads = true
  }
  assert.deepEqual(await retentionJudge(ledger, 'read-new'), { ok: true, effort: 'high' })
  assert.deepEqual(timers.delays(), [100])
  timers.fireOne()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(storage.control.deleteCalls, [])
  assert.deepEqual(timers.delays(), [200])
  storage.control.rejectReads = false
  timers.fireOne()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(storage.control.deleteCalls, ['read-old'])
  assert.equal(ledger.getRetentionStats().excessCompletions, 0)
  assert.deepEqual(timers.delays(), [])
})

test('retention coalesces bounded retries with backoff without leaking storage errors', async (t) => {
  const timers = mockRetentionTimers(t)
  const storage = createStorage()
  const events = []
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 1, recordEvent: event => events.push(event) })
  t.after(() => ledger.close())
  await retentionJudge(ledger, 'stalled-old')
  storage.control.failDeleteWith = Object.assign(new Error('private prompt and D:/private/store'), { code: 'EIO' })
  assert.deepEqual(await retentionJudge(ledger, 'stalled-new'), { ok: true, effort: 'high' })
  assert.deepEqual(await retentionJudge(ledger, 'stalled-latest'), { ok: true, effort: 'high' })
  assert.deepEqual(storage.control.deleteCalls, ['stalled-old'], 'new work must not bypass the pending retry')

  for (const delay of [100, 200, 400]) {
    assert.deepEqual(timers.delays(), [delay])
    timers.fireOne()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(timers.delays(), [60_000])
  assert.deepEqual(storage.control.deleteCalls, Array(4).fill('stalled-old'))
  assert.equal(ledger.failed, false)
  const stats = ledger.getRetentionStats()
  assert.equal(Object.isFrozen(stats), true)
  assert.deepEqual(stats, {
    queuedCompletions: 3, excessCompletions: 2, pendingJudgements: 0, recoveredPendingJudgements: 0,
    deleteAttempts: 4, deleteFailures: 4, retryScheduled: true, stalledReason: 'retry-exhausted',
  })
  const stalls = events.filter(event => event.type.startsWith('ledger.retention.'))
  assert.equal(stalls.length, 1)
  assert.deepEqual(stalls[0], { type: 'ledger.retention.stalled', at: stalls[0].at, reason: 'retry-exhausted' })
  storage.control.failDeleteWith = null
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'stalled-unrelated' }), { ok: true, attemptId: 'a1' })
  assert.deepEqual(storage.control.deleteCalls, Array(4).fill('stalled-old'), 'primary calls must not reset an exhausted budget')
  assert.deepEqual(timers.delays(), [60_000])
  timers.fireOne()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ledger.getRetentionStats().excessCompletions, 0)
  assert.equal(ledger.getRetentionStats().stalledReason, null)
  assert.deepEqual(timers.delays(), [])
})

test('closing cancels a scheduled retry without starting a delete', async (t) => {
  const timers = mockRetentionTimers(t)
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 1 })
  t.after(() => ledger.close())
  await retentionJudge(ledger, 'close-old')
  storage.control.failDeleteWith = new Error('temporary delete failure')
  await retentionJudge(ledger, 'close-new')
  assert.deepEqual(timers.delays(), [100])
  assert.equal(ledger.getRetentionStats().retryScheduled, true)
  await ledger.close()
  assert.deepEqual(timers.delays(), [])
  assert.equal(ledger.getRetentionStats().retryScheduled, false)
  assert.deepEqual(storage.control.deleteCalls, ['close-old'])
})

test('closing waits for a real retry delete and its retirement fences overlapping work', async (t) => {
  const timers = mockRetentionTimers(t)
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 1 })
  const entered = deferredPromise()
  const gate = deferredPromise()
  t.after(async () => {
    gate.resolve()
    await ledger.close()
  })
  await retentionJudge(ledger, 'deleting-old')
  storage.control.failDeleteWith = new Error('temporary delete failure')
  await retentionJudge(ledger, 'deleting-new')
  storage.control.failDeleteWith = null
  storage.control.beforeDelete = () => {
    entered.resolve()
    return gate.promise
  }
  timers.fireOne()
  await entered.promise
  let paid = 0
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'deleting-old' }, () => {
    paid += 1
    return { ok: true, effort: 'high' }
  }), { ok: false, reason: 'persistence' })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'deleting-old' }), { ok: false, reason: 'persistence' })
  assert.equal(paid, 0)
  let closed = false
  const closing = ledger.close().then(() => { closed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, false)
  assert.notEqual(storage.facility.get(DOMAIN), undefined)
  gate.resolve()
  await closing
  assert.deepEqual(timers.delays(), [])
  assert.equal(storage.facility.get(DOMAIN), undefined)
  assert.equal(storage.medium.tables.get(TABLE).has('deleting-old'), false)
  assert.deepEqual(storage.control.deleteCalls, ['deleting-old', 'deleting-old'])
})

test('startup retention cannot retire a cached judgement requested during open', async (t) => {
  const medium = createMedium()
  for (const [taskId, effort] of [['cached-old', 'low'], ['cached-new', 'high']]) {
    seed(medium, taskId, {
      schema: 1, taskId, attemptSeq: 0, attempts: [],
      judgement: { status: 'done', outcome: { ok: true, effort } },
    })
  }
  const storage = createStorage(medium)
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 1 })
  t.after(() => ledger.close())
  let paid = 0
  assert.deepEqual(await ledger.judgeOnce({ taskId: 'cached-old' }, () => {
    paid += 1
    return { ok: true, effort: 'high' }
  }), { ok: true, effort: 'low' })
  assert.equal(paid, 0)
  assert.deepEqual(storage.control.deleteCalls, ['cached-old'], 'capacity applies after releasing the read guard')
})

test('a queued cleanup cannot delete a task while beginAttempt is starting a new attempt', async () => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage), { maxRetainedTasks: 1 })
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'race-a', requestId: 'r-a' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'race-a', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({
    taskId: 'race-a', attemptId: 'a1', state: 'dispatched', childId: 'child-race-a',
  }), true)
  assert.equal(await ledger.observe({ taskId: 'race-a', attemptId: 'a1', state: 'succeeded' }), true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'race-b', requestId: 'r-b' }), {
    ok: true, attemptId: 'a1',
  })
  assert.equal(await ledger.observe({ taskId: 'race-b', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({
    taskId: 'race-b', attemptId: 'a1', state: 'dispatched', childId: 'child-race-b',
  }), true)

  const claimEntered = deferredPromise()
  const claimGate = deferredPromise()
  let held = false
  storage.control.beforePut = (key) => {
    if (!held && key === 'race-a') {
      held = true
      claimEntered.resolve()
      return claimGate.promise
    }
    return undefined
  }
  const claim = ledger.judgeOnce({ taskId: 'race-a', revision: 2 }, async () => {
    throw new Error('claim put is expected to fail before judging')
  })
  await claimEntered.promise

  const observedB = ledger.observe({ taskId: 'race-b', attemptId: 'a1', state: 'succeeded' })
  await waitFor(() => recordOf(storage, 'race-b')?.attempts[0].state === 'succeeded', 'race-b durable completion')
  await new Promise(resolve => setImmediate(resolve))

  const retriedA = ledger.beginAttempt({
    taskId: 'race-a', requestId: 'r-a-next', continuation: true,
  })
  claimGate.reject(Object.assign(new Error('transient claim write failure'), { code: 'EIO' }))

  assert.deepEqual(await claim, { ok: false, reason: 'persistence' })
  assert.equal(await observedB, true)
  assert.deepEqual(await retriedA, { ok: true, attemptId: 'a2' })
  assert.deepEqual(storage.control.deleteCalls, [], 'cleanup skipped the guarded task instead of deleting its old record')
  const current = recordOf(storage, 'race-a')
  assert.equal(current.attemptSeq, 2)
  assert.equal(current.attempts[0].state, 'succeeded')
  assert.equal(current.attempts[1].attemptId, 'a2')
  assert.equal(current.attempts[1].state, 'planned')
  assert.equal(ledger.failed, false)
  assert.equal(recordOf(storage, 'race-b').attempts[0].state, 'succeeded')
  await ledger.close()
})

test('guarded begin compares the effective exact attempt in the task chain before writing', async t => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  t.after(() => ledger.close())
  const taskId = 'guarded-task'
  const childId = 'guarded-child'
  const parentId = 'guarded-parent'
  const role = 'fixer'
  const initial = { taskId, role, parentId, requestId: 'first' }
  const current = { taskId, role, parentId, continuationChildId: childId, continuation: true, expectedAttemptId: 'a1' }
  const changed = { ok: false, reason: 'attempt-changed' }
  assert.deepEqual(await ledger.beginAttempt({ ...current, requestId: 'missing' }), changed)
  assert.deepEqual(await ledger.beginAttempt(initial), { ok: true, attemptId: 'a1' })
  for (const state of ['dispatched', 'running', 'succeeded']) {
    assert.equal(await ledger.observe({ taskId, attemptId: 'a1', childId, state }), true)
  }
  assert.deepEqual(await ledger.beginAttempt({ ...current, parentId: 'other-parent', requestId: 'foreign' }), changed)
  assert.deepEqual(await ledger.beginAttempt({ ...current, continuationChildId: 'other-child', requestId: 'other-child' }), changed)
  assert.deepEqual(await ledger.beginAttempt({ ...current, role: 'explorer', requestId: 'other-role' }), changed)
  assert.deepEqual(await ledger.beginAttempt({ ...current, requestId: 'lost-lock', verifyCurrent: () => false }), changed)
  assert.deepEqual(await ledger.beginAttempt({ ...current, requestId: 'wrong-anchor', resumeChildId: childId, resumeFromAttemptId: 'a2' }),
    { ok: false, reason: 'continuation-denied' })
  assert.equal(recordOf(storage, taskId).attemptSeq, 1)
  assert.deepEqual(await ledger.beginAttempt({ ...current, requestId: 'unsent' }), { ok: true, attemptId: 'a2' })
  assert.equal(await ledger.observe({ taskId, attemptId: 'a2', state: 'failed', noSend: true }), true)
  assert.deepEqual(await ledger.beginAttempt({ ...current, expectedAttemptId: 'a2', requestId: 'not-effective' }), changed)
  const [winner, loser] = await Promise.all(['parallel-a', 'parallel-b'].map(requestId =>
    ledger.beginAttempt({ ...current, requestId })))
  assert.deepEqual(winner, { ok: true, attemptId: 'a3' })
  assert.deepEqual(loser, changed)
  assert.equal(recordOf(storage, taskId).attemptSeq, 3)
})

test('task sources copy exact dependency references; only handoff allows a nonblank summary', () => {
  const ref = { taskId: 'A', attemptId: 'a12' }
  const handoff = { ...ref, summary: `  ${'x'.repeat(4096)}  ` }
  for (const field of ['failureSource', 'handoff']) {
    const parsed = parseTaskSource(ref, field)
    assert.deepEqual(parsed, ref)
    assert.notEqual(parsed, ref)
    for (const value of [undefined, null, [ref], Object.create(ref), { ...ref, taskId: ' A' },
      { ...ref, taskId: 'x'.repeat(513) }, { ...ref, attemptId: 'a01' }, { ...ref, extra: undefined },
      { ...ref, [Symbol()]: true }]) assert.equal(parseTaskSource(value, field), undefined)
  }
  assert.deepEqual(parseTaskSource(handoff, 'handoff'), handoff)
  for (const summary of [undefined, null, 1, '', '  \n']) {
    assert.equal(parseTaskSource({ ...ref, summary }, 'handoff'), undefined)
  }
  assert.equal(parseTaskSource(ref, 'unknown'), undefined)
  assert.equal(parseTaskSource(handoff, 'failureSource'), undefined)
  assert.equal(parseTaskDependencies([handoff]), undefined)
})

test('dependent begins share a succeeded prerequisite until its own write is queued', async t => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  const entered = deferredPromise()
  const gate = deferredPromise()
  t.after(async () => { gate.resolve(); await ledger.close() })
  const parentId = 'parent'
  const prerequisite = { taskId: 'A', parentId, role: 'explorer' }
  const dependsOn = [{ taskId: 'A', attemptId: 'a1' }]
  const first = { ok: true, attemptId: 'a1' }
  assert.deepEqual(await ledger.beginAttempt({ ...prerequisite, requestId: 'initial' }), first)
  for (const state of ['dispatched', 'running', 'succeeded']) {
    assert.equal(await ledger.observe({ ...dependsOn[0], childId: 'child', state }), true)
  }

  const writes = []
  storage.control.beforePut = (key, record) => {
    writes.push([key, record.attempts.at(-1).state])
    if (key !== 'B') return
    entered.resolve()
    return gate.promise
  }
  const consumer = { parentId, dependsOn, verifyDependencies: () => true }
  assert.equal(ledger.checkDependencies(dependsOn, parentId, consumer.verifyDependencies), true)
  const b = ledger.beginAttempt({ ...consumer, taskId: 'B' })
  await entered.promise
  let calls = 0
  const verifyDependencies = () => { calls++; return true }
  const ready = ledger.checkDependencies(dependsOn, parentId, verifyDependencies)
  const preflight = { ready, calls }
  const c = ledger.beginAttempt({ ...consumer, taskId: 'C', verifyDependencies })
  const next = ledger.beginAttempt({ ...prerequisite, requestId: 'cont', continuation: true,
    continuationChildId: 'child', expectedAttemptId: 'a1' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(recordOf(storage, 'A').attempts.at(-1).state, 'succeeded')
  assert.equal(ledger.checkDependencies(dependsOn, parentId, consumer.verifyDependencies), false, 'a queued write is not ready')
  gate.resolve()
  assert.deepEqual(await Promise.all([b, c]), [first, first])
  assert.deepEqual(await next, { ok: true, attemptId: 'a2' })
  assert.deepEqual(writes, [['B', 'planned'], ['C', 'planned'], ['A', 'planned']])
  assert.deepEqual(preflight, { ready: true, calls: 1 })
  assert.equal(calls, 2, 'C must recheck its dependency before writing')
})

test('dependent begin waits for the prerequisite task chain and refuses without creating a record', async t => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  const entered = deferredPromise()
  const gate = deferredPromise()
  t.after(async () => { gate.resolve(); await ledger.close() })
  const parentId = 'dependency-parent'
  const taskId = 'dependency-task'
  const childId = 'dependency-child'
  const role = 'explorer'
  const dependsOn = [{ taskId, attemptId: 'a1' }]
  const dependency = { taskId: 'consumer', parentId, dependsOn, verifyDependencies: () => true }
  const unavailable = { ok: false, reason: 'dependency-not-ready' }
  assert.equal(await ledger.checkDependencies(dependsOn, parentId, () => true), false)
  assert.deepEqual(await ledger.beginAttempt({ taskId, role, parentId, requestId: 'initial' }), { ok: true, attemptId: 'a1' })
  for (const state of ['dispatched', 'running', 'succeeded']) {
    assert.equal(await ledger.observe({ taskId, attemptId: 'a1', childId, state }), true)
  }
  assert.deepEqual(await ledger.beginAttempt({ ...dependency, parentId: 'foreign-parent', verifyDependencies: () => {
    assert.fail('foreign attempt must not be disclosed to the host verifier')
  } }), unavailable)
  assert.equal(ledger.checkDependencies(dependsOn, parentId, attempt => {
    assert.deepEqual(attempt, { taskId, attemptId: 'a1', childId, role })
    return true
  }), true)
  assert.equal(await ledger.checkDependencies(dependsOn, parentId, () => undefined), false)
  storage.control.beforePut = key => {
    if (key !== taskId) return
    entered.resolve()
    return gate.promise
  }
  const newAttempt = ledger.beginAttempt({ taskId, parentId, role, requestId: 'cont', continuation: true,
    continuationChildId: childId, expectedAttemptId: 'a1' })
  await entered.promise
  assert.equal(ledger.checkDependencies(dependsOn, parentId, () => true), false, 'a pending write is not ready')
  const dependent = ledger.beginAttempt(dependency)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(recordOf(storage, 'consumer'), undefined)
  gate.resolve()
  assert.deepEqual(await newAttempt, { ok: true, attemptId: 'a2' })
  assert.deepEqual(await dependent, unavailable)
  assert.equal(recordOf(storage, 'consumer'), undefined)
})

test('only the latest durable verified failure exposes a whitelisted failure class, including after reopen', async t => {
  const storage = createStorage()
  const ledger = createTaskLedger(ctxFor(storage))
  const role = 'explorer'
  const parentId = 'parent'
  async function record(taskId, reason, failureClass) {
    const { attemptId } = await ledger.beginAttempt({ taskId, role, parentId })
    const attempt = { taskId, attemptId, childId: `child-${taskId}` }
    assert.equal(await ledger.observe({ ...attempt, state: 'dispatched' }), true)
    assert.equal(await ledger.observe({ ...attempt, state: 'running' }), true)
    assert.equal(await ledger.observe({ ...attempt, state: 'failed', reason, failureClass }), true)
  }
  await record('verified', VERIFIED_CHILD_FAILURE, 'denied')
  await record('unverified', 'child-error', 'transient-provider')
  await record('invalid', VERIFIED_CHILD_FAILURE, 'PRIVATE_ERROR_TEXT')
  await record('latest', VERIFIED_CHILD_FAILURE, 'transient-provider')
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'latest', role, parentId, retry: true }), { ok: true, attemptId: 'a2' })
  assert.equal(recordOf(storage, 'invalid').attempts[0].failureClass, undefined)
  const { ledger: restarted } = await reopen(ledger, storage, storage.medium)
  t.after(() => restarted.close())
  const inspected = async taskId => (await restarted.inspectTask(taskId)).task.attempts
  const [verified] = await inspected('verified')
  assert.equal(verified.failureClass, 'denied')
  assert.equal(verified.resumableFailure, undefined)
  assert.equal((await inspected('unverified'))[0].failureClass, undefined)
  assert.equal((await inspected('invalid'))[0].failureClass, undefined)
  assert.equal((await inspected('latest'))[0].failureClass, undefined)
})
