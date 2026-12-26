import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import {
  awaitActivation,
  confirmedNotDeliveredCode,
  confirmedNotStartedCode,
  createRetainedChildWatch,
  discardActivation,
  holdUnconfirmedChild,
  markChildAttachFailure,
  observeChildLifecycle,
  stopActivation,
} from '../lib/child-lifecycle.js'
import { RUNTIME_REASONS } from '../lib/runtime-contract.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function never() {
  return new Promise(() => {})
}

test('awaitActivation keeps the unbounded normal path when no cancellation occurs', async () => {
  const terminal = deferred()
  let disposed = 0
  const activation = {
    childId: 'child-1',
    result: terminal.promise,
    dispose() {
      disposed += 1
      return Promise.resolve()
    },
  }
  const controller = new AbortController()
  let finished = false
  const waiting = awaitActivation(activation, controller.signal, { graceMs: 5 }).then(outcome => {
    finished = true
    return outcome
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(finished, false, 'normal results wait past the cancellation grace')
  assert.equal(disposed, 0)
  terminal.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' })
  const outcome = await waiting
  assert.equal(outcome.aborted, false)
  assert.equal(outcome.unconfirmed, false)
  assert.equal(outcome.timedOut, false)
  assert.equal(outcome.result.stopReason, 'completed')
  assert.equal(outcome.resultError, undefined)
  assert.equal(outcome.disposeError, undefined)
  assert.equal(disposed, 0)
})

test('awaitActivation bounds cancellation when both result and dispose never settle', async () => {
  let disposed = 0
  const activation = {
    childId: 'child-1',
    result: never(),
    dispose() {
      disposed += 1
      return never()
    },
  }
  const controller = new AbortController()
  const started = Date.now()
  const waiting = awaitActivation(activation, controller.signal, { graceMs: 20 })
  await Promise.resolve()
  controller.abort()
  const outcome = await waiting
  const elapsed = Date.now() - started
  assert.equal(disposed, 1)
  assert.equal(outcome.aborted, true)
  assert.equal(outcome.unconfirmed, true)
  assert.equal(outcome.timedOut, true)
  assert.equal(outcome.result, undefined)
  assert.equal(outcome.resultError, undefined)
  assert.equal(outcome.disposeError, undefined)
  assert.ok(elapsed < 500, `bounded cancel wait took ${elapsed}ms`)
})

test('awaitActivation marks cancellation unconfirmed on rejection or timeout without hanging', async () => {
  {
    let disposed = 0
    const activation = {
      childId: 'child-1',
      result: Promise.reject(new Error('result lost')),
      async dispose() { disposed += 1 },
    }
    const controller = new AbortController()
    controller.abort()
    const outcome = await awaitActivation(activation, controller.signal, { cancelGraceMs: 20 })
    assert.equal(disposed, 1)
    assert.equal(outcome.aborted, true)
    assert.equal(outcome.unconfirmed, true)
    assert.equal(outcome.timedOut, false)
    assert.equal(outcome.resultError.message, 'result lost')
  }

  {
    const activation = {
      childId: 'child-1',
      result: never(),
      async dispose() { throw new Error('teardown failed') },
    }
    const controller = new AbortController()
    const waiting = awaitActivation(activation, controller.signal, { activationGraceMs: 20 })
    await Promise.resolve()
    controller.abort()
    const started = Date.now()
    const outcome = await waiting
    assert.ok(Date.now() - started < 500)
    assert.equal(outcome.aborted, true)
    assert.equal(outcome.unconfirmed, true)
    assert.equal(outcome.disposeError.message, 'teardown failed')
  }

  {
    const activation = {
      childId: 'child-1',
      result: Promise.resolve({ output: [], stopReason: 'aborted' }),
      dispose: never,
    }
    const controller = new AbortController()
    const waiting = awaitActivation(activation, controller.signal, { disposeGraceMs: 20 })
    await Promise.resolve()
    controller.abort()
    const started = Date.now()
    const outcome = await waiting
    assert.ok(Date.now() - started < 500)
    assert.equal(outcome.aborted, true)
    assert.equal(outcome.unconfirmed, true)
    assert.equal(outcome.timedOut, true)
    assert.equal(outcome.result.stopReason, 'aborted')
  }

  {
    let disposed = 0
    const activation = {
      childId: 'child-1',
      result: never(),
      async dispose() {
        disposed += 1
        terminal.resolve({ output: [], stopReason: 'aborted' })
      },
    }
    const terminal = deferred()
    activation.result = terminal.promise
    const controller = new AbortController()
    const waiting = awaitActivation(activation, controller.signal, { graceMs: 20 })
    await Promise.resolve()
    controller.abort()
    const outcome = await waiting
    assert.equal(disposed, 1)
    assert.equal(outcome.aborted, true)
    assert.equal(outcome.unconfirmed, false)
    assert.equal(outcome.timedOut, false)
    assert.equal(outcome.result.stopReason, 'aborted')
  }
})

test('stopActivation and discardActivation are bounded when disposal hangs and silence late rejections', async () => {
  {
    const activation = { childId: 'child-1', result: Promise.resolve({}), dispose: never }
    const started = Date.now()
    const outcome = await stopActivation(activation, { graceMs: 20 })
    assert.ok(Date.now() - started < 500)
    assert.equal(outcome.confirmed, false)
    assert.equal(outcome.timedOut, true)
  }
  {
    const result = deferred()
    const activation = { childId: 'child-1', result: result.promise, dispose: never }
    const started = Date.now()
    const outcome = await discardActivation(activation, { graceMs: 20 })
    assert.ok(Date.now() - started < 500)
    assert.equal(outcome.confirmed, false)
    assert.equal(outcome.timedOut, true)
    result.reject(new Error('late result rejection is silenced'))
    await new Promise(resolve => setImmediate(resolve))
  }
})

test('stopActivation reports confirmed, sync throw, async rejection, and timeout outcomes', async () => {
  assert.deepEqual(await stopActivation(null), { confirmed: false, timedOut: false })
  assert.deepEqual(await stopActivation({ childId: 'child-1' }), { confirmed: false, timedOut: false })

  let calls = 0
  const confirmed = await stopActivation({
    dispose() {
      calls += 1
      return Promise.resolve()
    },
  })
  assert.deepEqual(confirmed, { confirmed: true, timedOut: false })
  assert.equal(calls, 1)

  const syncError = new Error('sync teardown failure')
  const sync = await stopActivation({
    dispose() {
      throw syncError
    },
  })
  assert.equal(sync.confirmed, false)
  assert.equal(sync.timedOut, false)
  assert.equal(sync.error, syncError)

  const asyncError = new Error('async teardown failure')
  const rejected = await stopActivation({
    dispose() {
      return Promise.reject(asyncError)
    },
  })
  assert.equal(rejected.confirmed, false)
  assert.equal(rejected.timedOut, false)
  assert.equal(rejected.error, asyncError)

  const getterError = new Error('dispose getter failure')
  const getter = await stopActivation({
    get dispose() {
      throw getterError
    },
  })
  assert.equal(getter.confirmed, false)
  assert.equal(getter.timedOut, false)
  assert.equal(getter.error, getterError)

  const started = Date.now()
  const timedOut = await stopActivation({ dispose: never }, { graceMs: 20 })
  assert.equal(timedOut.confirmed, false)
  assert.equal(timedOut.timedOut, true)
  assert.equal(timedOut.error, undefined)
  assert.ok(Date.now() - started < 500)
})

test('discardActivation returns the structured stop result and still silences result rejection', async () => {
  assert.deepEqual(await discardActivation(null), { confirmed: false, timedOut: false })

  let calls = 0
  const confirmed = await discardActivation({
    result: Promise.resolve({}),
    dispose() {
      calls += 1
    },
  }, { graceMs: 20 })
  assert.deepEqual(confirmed, { confirmed: true, timedOut: false })
  assert.equal(calls, 1)

  const error = new Error('discard teardown failed')
  const failed = await discardActivation({
    result: Promise.resolve({}),
    dispose() {
      throw error
    },
  }, { graceMs: 20 })
  assert.equal(failed.confirmed, false)
  assert.equal(failed.timedOut, false)
  assert.equal(failed.error, error)

  const timedOut = await discardActivation({
    result: Promise.resolve({}),
    dispose: never,
  }, { graceMs: 20 })
  assert.equal(timedOut.confirmed, false)
  assert.equal(timedOut.timedOut, true)

  const terminal = deferred()
  const pending = discardActivation({ result: terminal.promise, dispose: never }, { graceMs: 5 })
  terminal.reject(new Error('late result rejection is silenced'))
  const outcome = await pending
  assert.equal(outcome.confirmed, false)
  assert.equal(outcome.timedOut, true)
  await new Promise(resolve => setImmediate(resolve))
})

test('only rc.4 structured pre-publication codes prove that Spawn never started', () => {
  const controller = new AbortController()
  function hostError(code, name = 'SubagentError') { return Object.assign(new Error('not started'), { name, code }) }
  for (const code of ['NO_PROVIDER', 'PROVIDER_CHANGED', 'MODEL_UNAVAILABLE', 'ACTIVATION_LIMIT_REACHED',
    'WORKING_DIRECTORY_UNAVAILABLE']) {
    assert.equal(confirmedNotStartedCode(hostError(code), controller.signal), code, code)
  }
  for (const code of ['WORKING_DIRECTORY_INVALID', 'WORKING_DIRECTORY_NOT_FOUND', 'WORKING_DIRECTORY_UNAVAILABLE']) {
    assert.equal(confirmedNotStartedCode(hostError(code, 'WorkingDirectoryError'), controller.signal), code, code)
  }
  for (const error of [hostError('DRAINING'), hostError('ACTIVATION_CLOSING'), hostError('START_FAILED'),
    hostError('WORKING_DIRECTORY_INVALID'), hostError('MODEL_UNAVAILABLE', 'WorkingDirectoryError'),
    new Error('provider changed before dispatch'), { code: 'MODEL_UNAVAILABLE' },
    { name: 'SubagentError', code: 'MODEL_UNAVAILABLE' },
    { name: 'WorkingDirectoryError', code: 'WORKING_DIRECTORY_NOT_FOUND' }, undefined]) {
    assert.equal(confirmedNotStartedCode(error, controller.signal), undefined)
  }
  const reason = hostError('MODEL_UNAVAILABLE')
  controller.abort(reason)
  assert.equal(confirmedNotStartedCode(reason, controller.signal), undefined)
  const cwdReason = hostError('WORKING_DIRECTORY_NOT_FOUND', 'WorkingDirectoryError')
  const cwdController = new AbortController()
  cwdController.abort(cwdReason)
  assert.equal(confirmedNotStartedCode(cwdReason, cwdController.signal), undefined)
})

test('private attach failures bind to the reserved child id and never trust lookalike or external errors', () => {
  const controller = new AbortController()
  const message = 'auto-slim: refusing child role "fixer": the scoped ToolGuard could not be installed (denied)'
  const attachError = Object.freeze(new Error(message))
  assert.equal(markChildAttachFailure(attachError, 'child-1'), attachError)
  assert.equal(confirmedNotStartedCode(attachError, controller.signal, 'child-1'), 'CHILD_ATTACH_FAILED')
  assert.equal(confirmedNotStartedCode(attachError, controller.signal), undefined)
  assert.equal(confirmedNotStartedCode(attachError, controller.signal, 'child-2'), undefined)
  assert.equal(confirmedNotStartedCode(attachError, controller.signal, ''), undefined)

  const lookalike = Object.assign(new Error(message), {
    name: 'WorkingDirectoryError',
    code: 'CHILD_ATTACH_FAILED',
    childId: 'child-1',
  })
  assert.equal(confirmedNotStartedCode(lookalike, controller.signal, 'child-1'), undefined)
  const external = new Error(message)
  assert.equal(confirmedNotStartedCode(external, controller.signal, 'child-1'), undefined)
  assert.equal(markChildAttachFailure(external, ''), external)
  assert.equal(confirmedNotStartedCode(external, controller.signal, 'child-1'), undefined)

  const rootReason = new Error('caller cancelled attach')
  markChildAttachFailure(rootReason, 'child-1')
  controller.abort(rootReason)
  assert.equal(confirmedNotStartedCode(rootReason, controller.signal, 'child-1'), undefined)
})

test('only documented pre-delivery send codes prove that a continuation message was not accepted', () => {
  function hostError(code) { return Object.assign(new Error('not delivered'), { name: 'SubagentError', code }) }
  for (const code of [
    'CONTINUATION_UNAVAILABLE', 'NOT_RESUMABLE', 'NOT_CONTINUABLE', 'UNAUTHORIZED', 'INPUT_CLOSED',
    'ACTIVATION_CLOSING', 'DRAINING', 'ACTIVATION_LIMIT_REACHED', 'PERSISTENCE_UNAVAILABLE',
    'MODEL_DOES_NOT_SUPPORT_IMAGES',
  ]) {
    assert.equal(confirmedNotDeliveredCode(hostError(code)), code)
  }
  for (const error of [
    new Error('timeout'),
    Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
    hostError('CANCELLED'),
    hostError('ACTIVATION_TEARDOWN_FAILED'),
    hostError('PERSISTENCE_UNCONFIRMED'),
    hostError('UNKNOWN'),
    { code: 'CONTINUATION_UNAVAILABLE' },
    undefined,
    null,
    { get code() { throw new Error('unreadable') } },
  ]) {
    assert.equal(confirmedNotDeliveredCode(error), undefined)
  }
})

test('retained watcher requires an ordered exact native terminal pair and observes arbitrary later ticks', async () => {
  const emitter = new EventEmitter()
  const ctx = { on(name, listener) {
    emitter.on(name, listener)
    return () => emitter.off(name, listener)
  } }
  const observation = observeChildLifecycle(ctx, 'child-1')
  const identity = { id: 'child-1', parentSessionId: 'parent-1', runId: 'run-1' }
  const seen = []
  const end = (stopReason, overrides) => emitter.emit('subagent/end', { ...identity, stopReason, ...overrides })
  end('completed')
  const watch = createRetainedChildWatch(observation, 'parent-1', reason => {
    seen.push(reason)
    observation.dispose()
  }, () => seen.push('started'))
  watch.checkExisting()
  for (let tick = 0; tick < 3; tick += 1) await new Promise(resolve => setImmediate(resolve))
  emitter.emit('subagent/start', { ...identity, parentSessionId: 'wrong-parent' })
  end('completed')
  assert.deepEqual(seen, [])
  emitter.emit('subagent/start', identity)
  end('completed', { id: 'wrong-child' })
  end('completed', { parentSessionId: 'wrong-parent' })
  end('completed', { runId: 'wrong-run' })
  end('running')
  end(undefined)
  assert.deepEqual(seen, ['started'])
  end('max-tokens')
  end('completed')
  watch.dispose()
  assert.deepEqual(seen, ['started', 'max-tokens'])
  assert.deepEqual(emitter.eventNames(), [])
})

test('a resolved malformed cancellation result remains unconfirmed', async () => {
  const controller = new AbortController()
  controller.abort()
  for (const result of [undefined, { stopReason: 'running' }, { get stopReason() { throw Error('unreadable') } }]) {
    const outcome = await awaitActivation({ result: Promise.resolve(result), async dispose() {} }, controller.signal)
    assert.equal(outcome.unconfirmed, true)
    assert.equal(outcome.timedOut, false)
    assert.equal(await outcome.lateProof, undefined)
  }
})

test('a rejected disposal with no rejection detail is still unconfirmed', async () => {
  const controller = new AbortController()
  controller.abort()
  const outcome = await awaitActivation({ result: Promise.resolve({ stopReason: 'aborted' }),
    dispose: () => Promise.reject(undefined) }, controller.signal)
  assert.equal(outcome.unconfirmed, true)
})

test('awaitActivation lateProof waits for both original settlements and a recognized terminal result', async () => {
  {
    const terminal = deferred()
    const teardown = deferred()
    let disposeCalls = 0
    const activation = {
      childId: 'child-1',
      result: terminal.promise,
      dispose() {
        disposeCalls += 1
        return teardown.promise
      },
    }
    const controller = new AbortController()
    const waiting = awaitActivation(activation, controller.signal, { graceMs: 10 })
    controller.abort()
    const outcome = await waiting
    assert.equal(outcome.unconfirmed, true)
    assert.equal(outcome.timedOut, true)
    let proofResolved = false
    void outcome.lateProof.then(() => { proofResolved = true })
    terminal.resolve({ output: [], stopReason: 'completed' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(proofResolved, false, 'the terminal result alone is not the late proof')
    teardown.resolve()
    assert.equal(await outcome.lateProof, 'completed')
    assert.equal(disposeCalls, 1)
  }
  for (const variant of ['nonterminal', 'result-rejected', 'dispose-rejected']) {
    const terminal = deferred()
    const teardown = deferred()
    const activation = {
      childId: 'child-1',
      result: terminal.promise,
      dispose: () => teardown.promise,
    }
    const controller = new AbortController()
    const waiting = awaitActivation(activation, controller.signal, { graceMs: 5 })
    controller.abort()
    const outcome = await waiting
    if (variant === 'nonterminal') {
      terminal.resolve({ output: [], stopReason: 'running' })
      teardown.resolve()
    } else if (variant === 'result-rejected') {
      terminal.reject(new Error('result lost'))
      teardown.resolve()
    } else {
      terminal.resolve({ output: [], stopReason: 'completed' })
      teardown.reject(new Error('teardown failed'))
    }
    assert.equal(await outcome.lateProof, undefined, variant)
  }
})

test('awaitActivation, stopActivation and discardActivation share one disposal call', async () => {
  let calls = 0
  const activation = {
    result: Promise.resolve({ output: [], stopReason: 'aborted' }),
    dispose() {
      calls += 1
      return Promise.resolve()
    },
  }
  const controller = new AbortController()
  const waiting = awaitActivation(activation, controller.signal, { graceMs: 10 })
  controller.abort()
  const outcome = await waiting
  assert.equal(outcome.aborted, true)
  assert.equal(outcome.unconfirmed, false)
  assert.equal(calls, 1)
  assert.deepEqual(await stopActivation(activation, { graceMs: 10 }), { confirmed: true, timedOut: false })
  assert.deepEqual(await discardActivation(activation, { graceMs: 10 }), { confirmed: true, timedOut: false })
  assert.equal(calls, 1)
})

test('holdUnconfirmedChild persists terminal state before unlocking and retains the lock on refusal', async () => {
  for (const refused of [false, true]) {
    const emitter = new EventEmitter()
    const ctx = { on(name, listener) {
      emitter.on(name, listener)
      return () => emitter.off(name, listener)
    } }
    const observation = observeChildLifecycle(ctx, 'child-1')
    const pendingRetentions = new Set()
    const writes = []
    const unlocked = []
    const write = deferred()
    holdUnconfirmedChild({
      childId: 'child-1',
      parentId: 'parent-1',
      observation,
      pendingRetentions,
      observe(state, extra) {
        writes.push({ state, ...extra })
        return write.promise.then(() => !refused)
      },
      onStarted() {},
      releaseLock(status, forget) {
        unlocked.push({ status, forget })
      },
      proof: Promise.resolve('completed'),
      cancelled: true,
      durable: true,
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(writes, [{ state: 'cancelled', childId: 'child-1', reason: 'aborted' }])
    assert.deepEqual(unlocked, [], 'the lock waits for the terminal write')
    write.resolve()
    await new Promise(resolve => setImmediate(resolve))
    if (refused) {
      assert.deepEqual(unlocked, [])
      assert.equal(pendingRetentions.size, 1)
      const entry = [...pendingRetentions][0]
      await entry.dispose()
      assert.deepEqual(unlocked, [{ status: 'aborted', forget: false }])
      assert.equal(pendingRetentions.size, 0)
    } else {
      assert.deepEqual(unlocked, [{ status: 'aborted', forget: false }])
      assert.equal(pendingRetentions.size, 0)
    }
    assert.deepEqual(emitter.eventNames(), [])
  }
})

test('verified retained cancellation waits for the matched end and records its actual outcome once', async () => {
  for (const [stopReason, state, status, reason] of [
    ['completed', 'succeeded', 'completed', undefined],
    ['error', 'failed', 'failed', 'child-error'],
    ['aborted', 'cancelled', 'aborted', RUNTIME_REASONS.VERIFIED_CANCELLATION],
  ]) {
    const emitter = new EventEmitter()
    const ctx = { on(name, listener) {
      emitter.on(name, listener)
      return () => emitter.off(name, listener)
    } }
    const observation = observeChildLifecycle(ctx, 'child-1')
    const pendingRetentions = new Set()
    const writes = []
    const unlocked = []
    holdUnconfirmedChild({
      childId: 'child-1',
      parentId: 'parent-1',
      observation,
      pendingRetentions,
      observe(nextState, extra) {
        writes.push({ state: nextState, ...extra })
        return true
      },
      onStarted() {},
      releaseLock(nextStatus, forget) {
        unlocked.push({ status: nextStatus, forget })
      },
      proof: Promise.resolve('completed'),
      cancelled: true,
      verifiedOutcome: true,
      durable: true,
    })
    const identity = { id: 'child-1', parentSessionId: 'parent-1', runId: 'run-1' }
    assert.deepEqual(writes, [], stopReason)
    assert.deepEqual(unlocked, [], stopReason)
    emitter.emit('subagent/start', identity)
    emitter.emit('subagent/end', { ...identity, runId: 'other-run', stopReason: 'completed' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(writes, [], `${stopReason}: an unmatched end never settles`)
    emitter.emit('subagent/end', { ...identity, stopReason })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(writes, [{
      state,
      childId: 'child-1',
      ...(reason === undefined ? {} : { reason }),
    }], stopReason)
    assert.deepEqual(unlocked, [{ status, forget: false }], stopReason)
    assert.equal(pendingRetentions.size, 0, stopReason)
    emitter.emit('subagent/end', { ...identity, stopReason })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(writes.length, 1, `${stopReason}: no duplicate terminal write or notice`)
    assert.equal(unlocked.length, 1, stopReason)
    assert.deepEqual(emitter.eventNames(), [], stopReason)
  }
})

test('verified retained cancellation accepts the paired original activation proof after both promises succeed', async () => {
  for (const [stopReason, state, status, reason, first] of [
    ['completed', 'succeeded', 'completed', undefined, 'result'],
    ['error', 'failed', 'failed', 'child-error', 'dispose'],
    ['aborted', 'cancelled', 'aborted', RUNTIME_REASONS.VERIFIED_CANCELLATION, 'result'],
  ]) {
    const emitter = new EventEmitter()
    const ctx = { on(name, listener) {
      emitter.on(name, listener)
      return () => emitter.off(name, listener)
    } }
    const observation = observeChildLifecycle(ctx, 'child-1')
    emitter.emit('subagent/start', {
      id: 'child-1', parentSessionId: 'parent-1', runId: 'proof-run-1',
    })
    const terminal = deferred()
    const teardown = deferred()
    const controller = new AbortController()
    const waiting = awaitActivation({
      childId: 'child-1',
      result: terminal.promise,
      dispose: () => teardown.promise,
    }, controller.signal, { graceMs: 1 })
    controller.abort()
    const outcome = await waiting
    assert.equal(outcome.unconfirmed, true, stopReason)
    assert.equal(typeof outcome.lateProof.then, 'function', stopReason)

    const pendingRetentions = new Set()
    const writes = []
    const unlocked = []
    const writeGate = deferred()
    holdUnconfirmedChild({
      childId: 'child-1',
      parentId: 'parent-1',
      observation,
      pendingRetentions,
      observe(nextState, extra) {
        writes.push({ state: nextState, ...extra })
        return writeGate.promise
      },
      onStarted() {},
      releaseLock(nextStatus, forget) {
        unlocked.push({ status: nextStatus, forget })
      },
      proof: outcome.lateProof,
      cancelled: true,
      verifiedOutcome: true,
      durable: true,
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(writes, [], stopReason)
    assert.deepEqual(unlocked, [], stopReason)

    if (first === 'result') {
      terminal.resolve({ output: [], stopReason })
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(writes, [], `${stopReason}: result alone is not proof`)
      teardown.resolve()
    } else {
      teardown.resolve()
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(writes, [], `${stopReason}: dispose alone is not proof`)
      terminal.resolve({ output: [], stopReason })
    }
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(writes, [{
      state,
      childId: 'child-1',
      ...(reason === undefined ? {} : { reason }),
    }], stopReason)
    assert.deepEqual(unlocked, [], `${stopReason}: the ledger write is still pending`)
    writeGate.resolve(true)
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(unlocked, [{ status, forget: false }], stopReason)
    assert.equal(pendingRetentions.size, 0, stopReason)
    assert.deepEqual(emitter.eventNames(), [], stopReason)
  }
})

test('verified retained cancellation refuses a paired proof contradicted by a seen terminal end', async () => {
  const emitter = new EventEmitter()
  const ctx = { on(name, listener) {
    emitter.on(name, listener)
    return () => emitter.off(name, listener)
  } }
  const observation = observeChildLifecycle(ctx, 'child-1')
  const terminal = deferred()
  const teardown = deferred()
  const controller = new AbortController()
  const waiting = awaitActivation({
    childId: 'child-1',
    result: terminal.promise,
    dispose: () => teardown.promise,
  }, controller.signal, { graceMs: 1 })
  controller.abort()
  const outcome = await waiting
  assert.equal(outcome.unconfirmed, true)
  emitter.emit('subagent/end', {
    id: 'child-1', parentSessionId: 'parent-1', runId: 'proof-run-1', stopReason: 'error',
  })

  const pendingRetentions = new Set()
  const writes = []
  const unlocked = []
  holdUnconfirmedChild({
    childId: 'child-1',
    parentId: 'parent-1',
    observation,
    pendingRetentions,
    observe(nextState, extra) {
      writes.push({ state: nextState, ...extra })
      return true
    },
    onStarted() {},
    releaseLock(nextStatus, forget) {
      unlocked.push({ status: nextStatus, forget })
    },
    proof: outcome.lateProof,
    cancelled: true,
    verifiedOutcome: true,
    durable: true,
  })
  terminal.resolve({ output: [], stopReason: 'completed' })
  teardown.resolve()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes, [], 'contradictory terminal evidence must not be replaced by the proof')
  assert.deepEqual(unlocked, [])
  assert.equal(pendingRetentions.size, 1)

  const entry = [...pendingRetentions][0]
  await entry.dispose()
  assert.deepEqual(unlocked, [{ status: 'aborted', forget: false }])
  assert.equal(pendingRetentions.size, 0)
})

test('holdUnconfirmedChild notifies late terminal only after a durable terminal write actually unlocks', async () => {
  const makeContext = () => {
    const emitter = new EventEmitter()
    const ctx = { on(name, listener) {
      emitter.on(name, listener)
      return () => emitter.off(name, listener)
    } }
    return { emitter, observation: observeChildLifecycle(ctx, 'child-1') }
  }
  const identity = { id: 'child-1', parentSessionId: 'parent-1', runId: 'run-1' }

  const { emitter, observation } = makeContext()
  const pendingRetentions = new Set()
  const order = []
  const late = []
  const writeGate = deferred()
  holdUnconfirmedChild({
    childId: 'child-1',
    parentId: 'parent-1',
    observation,
    pendingRetentions,
    observe(nextState, extra) {
      order.push(`write:${nextState}:${extra.reason ?? ''}`)
      return writeGate.promise
    },
    onStarted() {},
    onLateTerminal(info) {
      order.push(`notice:${info.status}`)
      late.push(info)
    },
    releaseLock(nextStatus) {
      order.push(`unlock:${nextStatus}`)
      return true
    },
    durable: true,
  })
  emitter.emit('subagent/start', identity)
  emitter.emit('subagent/end', { ...identity, stopReason: 'completed' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(order, ['write:succeeded:'])
  assert.deepEqual(late, [])
  writeGate.resolve(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(order, ['write:succeeded:', 'unlock:completed', 'notice:completed'])
  assert.deepEqual(late, [{
    childId: 'child-1', parentId: 'parent-1', stopReason: 'completed',
    status: 'completed', state: 'succeeded', reason: undefined,
  }])
  emitter.emit('subagent/end', { ...identity, stopReason: 'completed' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(late.length, 1, 'no duplicate late notice')

  for (const [label, refuseWrite] of [['write refused', true], ['teardown before terminal', false]]) {
    const next = makeContext()
    const writes = []
    const unlocked = []
    const notices = []
    const entry = []
    holdUnconfirmedChild({
      childId: 'child-1',
      parentId: 'parent-1',
      observation: next.observation,
      pendingRetentions,
      observe(nextState, extra) {
        writes.push({ state: nextState, ...extra })
        return !refuseWrite
      },
      onStarted() {},
      onLateTerminal() { notices.push('late') },
      releaseLock(nextStatus) {
        unlocked.push(nextStatus)
        return true
      },
      durable: true,
    })
    next.emitter.emit('subagent/start', identity)
    if (refuseWrite) {
      next.emitter.emit('subagent/end', { ...identity, stopReason: 'completed' })
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(writes.map(write => write.state), ['succeeded'], label)
      assert.deepEqual(unlocked, [], `${label}: refused terminal write keeps the lock`)
      assert.deepEqual(notices, [], `${label}: refused terminal write sends no notice`)
      await [...pendingRetentions][0].dispose()
      assert.deepEqual(unlocked, ['aborted'], label)
      assert.deepEqual(notices, [], `${label}: teardown never sends a late notice`)
    } else {
      entry.push([...pendingRetentions][0])
      await entry[0].dispose()
      assert.deepEqual(writes, [], label)
      assert.deepEqual(unlocked, ['aborted'], label)
      assert.deepEqual(notices, [], `${label}: teardown sends no late notice`)
    }
    assert.equal(pendingRetentions.size, 0, label)
  }
})
