// Tests for lib/task-ledger.js.
//
// The storage fixture below is deliberately strict and models only the public
// `ctx.storageDomain.open(spec)` contract observed in
// @deepseek-ai/dsh-storage-domain 0.3.0-rc.4: `open` validates the domain and
// every stored record through the spec's valueSchema, rejects a second open of
// the same name, keeps one authoritative record map, and rejects writes without
// mutating memory when persistence fails. A `medium` survives close/reopen so
// "restart" tests exercise real record round-trips. No host, backend, or real
// session is touched.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import {
  MAX_ATTEMPTS_PER_TASK,
  MAX_LOCAL_FAILED_TASKS,
  TASK_LEDGER_DOMAIN,
  createTaskLedger,
  getTaskLedger,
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
    /** Number of successful puts allowed before the next put rejects. */
    failPutAfter: null,
    /** Optional async hook (key, storedRecord) awaited before a validated put commits. */
    beforePut: null,
    opens: [],
  }

  const facility = {
    async open(spec) {
      control.opens.push({ name: spec.name, version: spec.version, layout: spec.layout })
      if (control.rejectOpen) throw new Error('storage open failed')
      assert.equal(spec.name, DOMAIN)
      assert.equal(spec.version, 1)
      assert.equal(spec.layout, 'single')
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
          return {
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
              records.delete(key)
              medium.tables.get(name)?.delete(key)
              return Promise.resolve(true)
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

test('a persisted pending judgement from a previous process is never re-judged', async () => {
  const medium = createMedium()
  seed(medium, 'task-orphan', {
    schema: 1,
    taskId: 'task-orphan',
    attemptSeq: 0,
    attempts: [],
    judgement: { status: 'pending', revision: 4, sessionId: 'session-orphan' },
  })
  const storage = createStorage(medium)
  const ledger = createTaskLedger(ctxFor(storage))
  let calls = 0
  const result = await ledger.judgeOnce({ taskId: 'task-orphan', revision: 5 }, async () => {
    calls += 1
    return { ok: true, effort: 'max' }
  })
  assert.deepEqual(result, { ok: false, reason: 'judge-pending' })
  assert.equal(calls, 0)
  assert.equal(recordOf(storage, 'task-orphan').judgement.status, 'pending')
  await ledger.close()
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

test('storage failures fail closed: no judge invocation, no memory fallback, and persistent refusal', async () => {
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
    assert.equal(ledger.failed, true)
    assert.equal(recordOf(storage, 'claim-fail'), undefined)
    const later = await ledger.judgeOnce({ taskId: 'claim-fail', revision: 2 }, async () => {
      calls += 1
      return { ok: true, effort: 'high' }
    })
    assert.deepEqual(later, { ok: false, reason: 'persistence' })
    assert.equal(calls, 0)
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
    // Force the domain open on a harmless call, then make reads fail.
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

  // A second request while the first is active is fenced and emits one gate event.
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

  // dispatched requires a real childId; a rejected observation writes and emits nothing.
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

  // Duplicate or conflicting observations are contained and never emit twice.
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

  // Terminal attempts are frozen: no second terminal event, no revival, no unknown attempt.
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'succeeded', childId }), false)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'running' }), false)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'admitted' }), false)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a9', state: 'failed' }), false)
  assert.equal(events.length, 4)
  assert.equal(recordOf(storage, taskId).attempts[0].state, 'succeeded')

  // A continuation needs a new requestId and a normal terminal predecessor.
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

test('retry is authorized only for same-process failed attempts and never after restart or cancellation', async () => {
  const medium = createMedium()
  const storage = createStorage(medium)
  const ledger = createTaskLedger(ctxFor(storage))

  // Retry after failure in the same process.
  const first = await ledger.beginAttempt({ taskId: 'task-retry', requestId: 'req-f' })
  assert.deepEqual(first, { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-retry', attemptId: 'a1', state: 'dispatched', childId: 'child-f1' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-retry', attemptId: 'a1', state: 'failed', reason: 'boom' }), true)
  assert.equal(recordOf(storage, 'task-retry').attempts[0].reason, 'boom')
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-retry', requestId: 'req-f', retry: true }), {
    ok: true,
    attemptId: 'a2',
  })
  // A retry can only follow a terminal attempt, and only the failed state.
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-retry', requestId: 'req-f', retry: true }), {
    ok: false,
    reason: 'attempt-active',
  })
  assert.equal(await ledger.observe({ taskId: 'task-retry', attemptId: 'a2', state: 'dispatched', childId: 'child-f2' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-retry', attemptId: 'a2', state: 'failed', reason: 'C:/secret/path boom' }), true)
  assert.equal(recordOf(storage, 'task-retry').attempts[1].reason, 'redacted')

  // A cancelled attempt cannot be retried or continued.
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

  // A succeeded attempt may not be retried.
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-succ', requestId: 'req-s' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-succ', attemptId: 'a1', state: 'dispatched', childId: 'child-s' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-succ', attemptId: 'a1', state: 'succeeded' }), true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-succ', requestId: 'req-s', retry: true }), {
    ok: false,
    reason: 'retry-denied',
  })

  // Without a requestId the taskId is the request identity: only same-process retry works.
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-noreq' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-noreq', attemptId: 'a1', state: 'failed', reason: 'pre-dispatch' }), true)
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-noreq', retry: true }), { ok: true, attemptId: 'a2' })
  assert.equal(await ledger.observe({ taskId: 'task-noreq', attemptId: 'a2', state: 'failed', reason: 'pre-dispatch' }), true)

  await ledger.close()
  const next = createStorage(medium)
  const reopened = createTaskLedger(ctxFor(next))
  // A previous-process failed attempt is not authorized for retry.
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-retry', requestId: 'req-f', retry: true }), {
    ok: false,
    reason: 'retry-denied',
  })
  // Nor may a failed attempt be continued as if it were a normal terminal.
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-retry', requestId: 'req-f2', continuation: true }), {
    ok: false,
    reason: 'continuation-denied',
  })
  // With no requestId, a new call on an already terminal task is a duplicate.
  const noReqRestart = await reopened.beginAttempt({ taskId: 'task-noreq', retry: true })
  assert.deepEqual(noReqRestart, { ok: false, reason: 'retry-denied' })
  await reopened.close()
})

test('a non-terminal attempt from a previous process is reported as unreconciled and only reconciles with a real startup record', async () => {
  const medium = createMedium()
  const storage = createStorage(medium)
  const events = []
  const ledger = createTaskLedger(ctxFor(storage), { recordEvent: event => events.push(event) })
  // A task with a real startup record before restart.
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-open', requestId: 'req-1' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-open', attemptId: 'a1', state: 'admitted' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-open', attemptId: 'a1', state: 'dispatched', childId: 'child-1' }), true)
  assert.equal(events.filter(event => event.type === 'child.started').length, 1)
  // A task with no startup evidence before restart.
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-planned', requestId: 'req-p' }), { ok: true, attemptId: 'a1' })
  await ledger.close()

  const next = createStorage(medium)
  const reopened = createTaskLedger(ctxFor(next), { recordEvent: event => events.push(event) })
  // Recovered non-terminal attempts are reported as unreconciled, never as active.
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-open', requestId: 'req-2', continuation: true }), {
    ok: false,
    reason: 'unreconciled',
  })
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-open', requestId: 'req-1', retry: true }), {
    ok: false,
    reason: 'unreconciled',
  })
  // Recovered attempts cannot be resumed through normal active states.
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a1', state: 'running' }), false)
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a1', state: 'dispatched', childId: 'child-1' }), false)
  // Explicitly marking it unreconciled is allowed and persists.
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a1', state: 'unreconciled' }), true)
  assert.equal(recordOf(next, 'task-open').attempts[0].state, 'unreconciled')
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a1', state: 'running' }), false)
  // The real stored startup record permits terminal reconciliation with its real childId.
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
  // The replaced attempt never revives.
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a1', state: 'failed' }), false)
  assert.equal(await reopened.observe({ taskId: 'task-open', attemptId: 'a2', state: 'succeeded' }), false)

  // Without a startup record, pseudo terminal states are rejected.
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

test('success requires a real startup record and pre-dispatch failures never fabricate attempt.terminal evidence', async () => {
  const storage = createStorage()
  const events = []
  const ledger = createTaskLedger(ctxFor(storage), { recordEvent: event => events.push(event) })
  const taskId = 'task-pre'

  assert.deepEqual(await ledger.beginAttempt({ taskId, requestId: 'r1' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'running' }), false)
  // succeeded cannot skip dispatch, even when the caller attaches a childId.
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'succeeded', childId: 'forged-child' }), false)
  assert.equal(recordOf(storage, taskId).attempts[0].state, 'planned')
  assert.equal(events.filter(event => event.type === 'attempt.terminal').length, 0)

  // A pre-dispatch failure is recorded without terminal evidence: only dispatch.gated carries the disposition.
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

  // A real dispatch is the startup record; terminal evidence then carries the real child and state.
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

  // Pre-dispatch cancellation behaves the same way.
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
  // Task A fails in process 1.
  assert.deepEqual(await ledger.beginAttempt({ taskId: 'task-A', requestId: 'rA' }), { ok: true, attemptId: 'a1' })
  assert.equal(await ledger.observe({ taskId: 'task-A', attemptId: 'a1', state: 'dispatched', childId: 'child-A' }), true)
  assert.equal(await ledger.observe({ taskId: 'task-A', attemptId: 'a1', state: 'failed', reason: 'boom' }), true)
  // Task C succeeds twice with two distinct requests: r1 then r2.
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
  // Process 2 creates B:a1; that must not authorize retrying A:a1 from process 1.
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-B', requestId: 'rB' }), { ok: true, attemptId: 'a1' })
  assert.deepEqual(await reopened.beginAttempt({ taskId: 'task-A', requestId: 'rA', retry: true }), {
    ok: false,
    reason: 'retry-denied',
  })
  // Replaying any historical requestId is not a new request, even after newer continuations.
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
  // A genuinely new request may continue the succeeded terminal.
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
  // Memory mode is documented as process-local: a fresh instance starts without prior records.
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

  // Cordis ctx.get reporting "not provided" is an explicit service absence → marked memory mode.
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

  // Refused, stale, duplicate and unknown-attempt observations never emit.
  assert.equal(await ledger.observe({ taskId, attemptId: 'a1', state: 'failed', childId }), false)
  assert.equal(await ledger.observe({ taskId, attemptId: 'a9', state: 'running' }), false)
  assert.equal(await ledger.observe({ taskId: 'task-missing', attemptId: 'a1', state: 'admitted' }), false)
  assert.equal(progressEvents.length, 7)

  // Existing public diagnostics keep their exact sanitized fields.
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
  // Attempt-creation persistence failure.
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
  assert.equal(ledger.failed, true)
  await ledger.close()

  // Observation persistence failure (no child yet and after a recorded child).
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

  // Duplicate gate refusal carries the last real attempt/state.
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

  // Reopening a domain with an unfinished attempt reports an unreconciled gate.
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
