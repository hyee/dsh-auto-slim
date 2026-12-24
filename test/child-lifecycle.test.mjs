// Unit tests for lib/child-lifecycle.js shared cancellation helpers.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import {
  awaitActivation,
  confirmedNotStartedCode,
  createRetainedChildWatch,
  discardActivation,
  observeChildLifecycle,
  stopActivation,
} from '../lib/child-lifecycle.js'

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
  // Rejected result with a settled disposal is unconfirmed without waiting for grace.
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

  // A rejecting disposal while the result hangs is bounded and unconfirmed.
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

  // A resolved terminal result cannot hide a disposal that never settles.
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

  // Confirmed cancellation stays successful and disposes exactly once.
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
  function hostError(code) { return Object.assign(new Error('not started'), { name: 'SubagentError', code }) }
  assert.equal(confirmedNotStartedCode(hostError('MODEL_UNAVAILABLE'), controller.signal), 'MODEL_UNAVAILABLE')
  assert.equal(confirmedNotStartedCode(hostError('PROVIDER_CHANGED'), controller.signal), 'PROVIDER_CHANGED')
  for (const error of [hostError('DRAINING'), hostError('ACTIVATION_CLOSING'), hostError('START_FAILED'),
    new Error('provider changed before dispatch'), { code: 'MODEL_UNAVAILABLE' }, undefined]) {
    assert.equal(confirmedNotStartedCode(error, controller.signal), undefined)
  }
  const reason = hostError('MODEL_UNAVAILABLE')
  controller.abort(reason)
  assert.equal(confirmedNotStartedCode(reason, controller.signal), undefined)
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
  end('completed') // A pre-start end is not retroactively matched.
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

test('a rejected disposal with no rejection detail is still unconfirmed', async () => {
  const controller = new AbortController()
  controller.abort()
  const outcome = await awaitActivation({ result: Promise.resolve({ stopReason: 'aborted' }),
    dispose: () => Promise.reject(undefined) }, controller.signal)
  assert.equal(outcome.unconfirmed, true)
})
