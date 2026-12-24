// Entry-evidence observer tests. They use deterministic fake host events only:
// no DSH boot, no subagent, no filesystem or clock dependency beyond Date.now.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createEntryEvidence, ENTRY_EVIDENCE_LIMIT } from '../lib/entry-evidence.js'

function createHost() {
  const listeners = new Map()
  const recorded = []
  const ctx = {
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
      return () => listeners.get(name)?.delete(listener)
    },
  }
  function emit(name, ...args) {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
  }
  return {
    ctx,
    emit,
    recorded,
    listeners,
    recordEvent: event => { recorded.push(event) },
  }
}

function nativeExec(callId, rootCallId = callId, sessionId = 'session-1') {
  return { name: 'orchestrator', callId, rootCallId, agent: { session: { id: sessionId } } }
}

function innerExec(callId, rootCallId, sessionId = 'session-1') {
  return {
    name: 'orchestrator',
    callId,
    rootCallId,
    agent: { session: { id: sessionId } },
    parent: { token: Symbol('outer-token') },
  }
}

function outerExec(callId, rootCallId = callId, sessionId = 'session-1') {
  return { name: 'run_code', callId, rootCallId, agent: { session: { id: sessionId } } }
}

function types(recorded) {
  return recorded.map(event => event.type)
}

function startOuter(host, callId, sessionId = 'session-1') {
  host.emit('session/event', { id: sessionId }, {
    type: 'tool/call',
    data: {
      callId,
      name: 'run_code',
      arguments: JSON.stringify({ code: 'SECRET_ARGS_SHOULD_NOT_BE_RETAINED', prompt: 'SECRET_PROMPT' }),
      turn: 1,
      step: 1,
    },
  })
}

test('factory validates the context; initial snapshot is bounded metadata only', () => {
  assert.throws(() => createEntryEvidence(null), TypeError)
  assert.throws(() => createEntryEvidence({}), TypeError)
  assert.throws(() => createEntryEvidence({ on: 'not-a-function' }), TypeError)
  const host = createHost()
  const observer = createEntryEvidence(host.ctx)
  assert.deepEqual(observer.snapshot(), {
    active: true,
    listening: true,
    pendingStarts: 0,
    calledRoots: 0,
    entered: 0,
    resultSeen: 0,
    settledOuter: 0,
    overflowed: false,
  })
  assert.deepEqual(Object.keys(observer).sort(), ['dispose', 'entered', 'noteSurface', 'snapshot'])
  assert.equal(ENTRY_EVIDENCE_LIMIT, 512)
  observer.dispose()
})

test('entered(exec) is the only direct entry proof and deduplicates by actual host call id', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  const exec = nativeExec('native-call-1')
  assert.equal(observer.entered(exec), true)
  assert.equal(observer.entered(exec), false)
  assert.deepEqual(types(host.recorded), ['entry.observed'])
  const observed = host.recorded[0]
  assert.deepEqual(observed, {
    type: 'entry.observed',
    sessionId: 'session-1',
    callId: 'native-call-1',
    rootCallId: 'native-call-1',
    layer: 'native',
    state: 'entered',
    at: observed.at,
  })
  assert.equal(typeof observed.at, 'number')
  assert.equal(JSON.stringify(observed).includes('taskId'), false)
  observer.dispose()
})

test('native success after entry is returned, not a launch; duplicate results emit once', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  const exec = nativeExec('native-call-2')
  observer.entered(exec)
  host.emit('tools/result', exec, {
    isError: false,
    content: [{ type: 'text', text: 'SECRET_CHILD_OUTPUT' }],
    value: { status: 'accepted', taskId: 'real-task' },
  })
  assert.deepEqual(types(host.recorded), ['entry.observed', 'entry.result'])
  assert.deepEqual(host.recorded[1], {
    type: 'entry.result',
    sessionId: 'session-1',
    callId: 'native-call-2',
    rootCallId: 'native-call-2',
    layer: 'native',
    state: 'returned',
    at: host.recorded[1].at,
  })
  assert.equal(Object.hasOwn(host.recorded[1], 'reason'), false)
  host.emit('tools/result', exec, { isError: false, content: [] })
  assert.equal(host.recorded.length, 2, 'duplicate host result is ignored')
  const text = JSON.stringify(host.recorded)
  assert.equal(text.includes('SECRET_CHILD_OUTPUT'), false)
  assert.equal(text.includes('taskId'), false)
  assert.equal(text.includes('accepted'), false)
  observer.dispose()
})

test('entered tool error is failed (plugin layer), never a host policy denial', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  const exec = nativeExec('native-call-3')
  observer.entered(exec)
  host.emit('tools/result', exec, {
    isError: true,
    error: { message: 'SECRET_TOOL_ERROR', info: { code: 'APPROVAL_REJECTED', name: 'ApprovalError' } },
  })
  const result = host.recorded.at(-1)
  assert.equal(result.type, 'entry.result')
  assert.equal(result.state, 'failed')
  assert.equal(Object.hasOwn(result, 'reason'), false, 'structured host code is not copied onto an entered failure')
  assert.equal(JSON.stringify(host.recorded).includes('SECRET_TOOL_ERROR'), false)

  const unknownExec = nativeExec('native-call-4')
  observer.entered(unknownExec)
  host.emit('tools/result', unknownExec, null)
  assert.equal(host.recorded.at(-1).state, 'unknown')
  observer.dispose()
})

test('without direct entry only structured host codes classify; text is never parsed', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  const cases = [
    ['unavailable-call', { isError: true, error: { info: { code: 'UNKNOWN_TOOL' }, message: 'unknown tool SECRET' } }, 'unavailable', 'UNKNOWN_TOOL'],
    ['blocked-rejected', { isError: true, error: { info: { code: 'APPROVAL_REJECTED' }, message: 'denied SECRET' } }, 'blocked', 'APPROVAL_REJECTED'],
    ['blocked-cancelled', { isError: true, error: { info: { code: 'APPROVAL_CANCELLED' } } }, 'blocked', 'APPROVAL_CANCELLED'],
    ['blocked-unavailable', { isError: true, error: { info: { code: 'APPROVAL_UNAVAILABLE' } } }, 'blocked', 'APPROVAL_UNAVAILABLE'],
    ['guard-denial', { isError: true, error: { message: 'policy denied SECRET' } }, 'unknown', undefined],
    ['unknown-code', { isError: true, error: { info: { code: 'SOME_POLICY_CODE' } } }, 'unknown', undefined],
    ['not-entered-success', { isError: false, content: [] }, 'unknown', undefined],
  ]
  for (const [callId, result] of cases) {
    host.emit('tools/result', nativeExec(callId), result)
    assert.equal(host.recorded.at(-1).type, 'entry.result', callId)
  }
  const results = host.recorded.filter(event => event.type === 'entry.result')
  assert.deepEqual(results.map(event => event.state), cases.map(item => item[2]))
  for (let i = 0; i < cases.length; i += 1) {
    assert.equal(results[i].reason, cases[i][3], cases[i][0])
    assert.equal(results[i].layer, 'native')
  }
  assert.equal(host.recorded.some(event => event.type === 'entry.observed'), false)
  assert.equal(JSON.stringify(host.recorded).includes('SECRET'), false)
  observer.dispose()
})

test('outer run_code success is not a launch: positively observed start + settlement proves no-call', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  startOuter(host, 'outer-1')
  host.emit('tools/result', outerExec('outer-1'), {
    isError: false,
    content: [{ type: 'text', text: 'SECRET_RUN_OUTPUT' }],
  })
  assert.deepEqual(types(host.recorded), ['entry.observation'])
  assert.deepEqual(host.recorded[0], {
    type: 'entry.observation',
    sessionId: 'session-1',
    rootCallId: 'outer-1',
    layer: 'ptc-outer',
    state: 'no-call',
    at: host.recorded[0].at,
  })
  assert.equal(JSON.stringify(host.recorded).includes('SECRET'), false)
  assert.equal(JSON.stringify(host.recorded).includes('taskId'), false)
  assert.equal(observer.snapshot().pendingStarts, 0)
  observer.dispose()
})

test('subscribing mid-call and seeing only the outer result is unknown, not no-call', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  host.emit('tools/result', outerExec('outer-midcall'), { isError: false, content: [] })
  assert.deepEqual(types(host.recorded), ['entry.observation'])
  assert.equal(host.recorded[0].state, 'unknown')
  assert.equal(host.recorded[0].reason, 'start-not-observed')
  assert.equal(host.recorded[0].layer, 'ptc-outer')

  // A start of a different outer call id is not proof for this settlement.
  startOuter(host, 'outer-other')
  host.emit('tools/result', outerExec('outer-midcall-2'), { isError: false, content: [] })
  assert.equal(host.recorded.at(-1).state, 'unknown')

  // A session tool/call for a non-transport tool never opens an outer scope.
  host.emit('session/event', { id: 'session-1' }, { type: 'tool/call', data: { callId: 'outer-native-start', name: 'orchestrator' } })
  host.emit('tools/result', outerExec('outer-native-start'), { isError: false, content: [] })
  assert.equal(host.recorded.at(-1).state, 'unknown')

  // An inconsistent outer rootCallId is not a trustworthy scope boundary.
  startOuter(host, 'outer-inconsistent')
  host.emit('tools/result', outerExec('outer-inconsistent', 'other-root'), { isError: false, content: [] })
  assert.equal(host.recorded.filter(event => event.type === 'entry.observation').length, 3)
  observer.dispose()
})

test('PTC outer success with a denied inner call binds only to the inner call id', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  startOuter(host, 'outer-3')
  const inner = innerExec('outer-3:ptc:1', 'outer-3')
  assert.equal(observer.entered(inner), true)
  host.emit('tools/result', inner, {
    isError: true,
    error: { message: 'SECRET_INNER_ERROR', info: { code: 'APPROVAL_REJECTED' } },
  })
  host.emit('tools/result', outerExec('outer-3'), { isError: false, content: [{ type: 'text', text: 'SECRET_OUTER' }] })

  const observed = host.recorded.find(event => event.type === 'entry.observed')
  assert.deepEqual({ ...observed, at: undefined }, {
    type: 'entry.observed', sessionId: 'session-1', callId: 'outer-3:ptc:1', rootCallId: 'outer-3', layer: 'ptc-inner', state: 'entered', at: undefined,
  })
  const results = host.recorded.filter(event => event.type === 'entry.result')
  assert.equal(results.length, 1)
  assert.equal(results[0].callId, 'outer-3:ptc:1')
  assert.equal(results[0].rootCallId, 'outer-3')
  assert.equal(results[0].layer, 'ptc-inner')
  assert.equal(results[0].state, 'failed', 'entered body failure is not a host rejection')
  const observations = host.recorded.filter(event => event.type === 'entry.observation')
  assert.equal(observations.length, 1)
  assert.equal(observations[0].state, 'called')
  assert.equal(observations[0].rootCallId, 'outer-3')
  assert.equal(host.recorded.some(event => event.callId === 'outer-3' && event.state === 'returned'), false)
  assert.equal(host.recorded.some(event => event.callId === 'outer-3' && event.state === 'entered'), false)
  assert.equal(JSON.stringify(host.recorded).includes('SECRET'), false)
  observer.dispose()
})

test('PTC inner not entered with a structured host code stays bound to the correct inner call id', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  startOuter(host, 'outer-denied')
  const inner = innerExec('outer-denied:ptc:1', 'outer-denied')
  host.emit('tools/result', inner, { isError: true, error: { info: { code: 'APPROVAL_REJECTED' } } })
  host.emit('tools/result', outerExec('outer-denied'), { isError: false, content: [] })
  const result = host.recorded.find(event => event.type === 'entry.result')
  assert.equal(result.callId, 'outer-denied:ptc:1')
  assert.equal(result.layer, 'ptc-inner')
  assert.equal(result.state, 'blocked')
  assert.equal(result.reason, 'APPROVAL_REJECTED')
  assert.equal(host.recorded.at(-1).state, 'called')
  assert.equal(host.recorded.some(event => event.type === 'entry.observed'), false)
  observer.dispose()
})

test('multiple inner calls in one run_code keep distinct actual call ids and results', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  startOuter(host, 'outer-multi')
  const first = innerExec('outer-multi:ptc:1', 'outer-multi')
  const second = innerExec('outer-multi:ptc:2', 'outer-multi')
  observer.entered(first)
  observer.entered(second)
  host.emit('tools/result', first, { isError: false, content: [] })
  host.emit('tools/result', second, { isError: true, error: { message: 'second failed' } })
  host.emit('tools/result', outerExec('outer-multi'), { isError: false, content: [] })

  const observed = host.recorded.filter(event => event.type === 'entry.observed')
  assert.deepEqual(observed.map(event => event.callId), ['outer-multi:ptc:1', 'outer-multi:ptc:2'])
  assert.equal(observed.every(event => event.rootCallId === 'outer-multi' && event.layer === 'ptc-inner'), true)
  const results = host.recorded.filter(event => event.type === 'entry.result')
  assert.deepEqual(results.map(event => [event.callId, event.state]), [
    ['outer-multi:ptc:1', 'returned'],
    ['outer-multi:ptc:2', 'failed'],
  ])
  assert.equal(results.every(event => event.rootCallId === 'outer-multi'), true)
  const observations = host.recorded.filter(event => event.type === 'entry.observation')
  assert.equal(observations.length, 1)
  assert.equal(observations[0].state, 'called')
  assert.equal(observer.snapshot().pendingStarts, 0)
  observer.dispose()
})

test('bound overflow never turns evidence into a no-call claim', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent, maxTracked: 2 })
  // Fill calledRoots with two roots seen only through inner orchestrator results.
  host.emit('tools/result', innerExec('r1:ptc:1', 'r1'), { isError: false })
  host.emit('tools/result', innerExec('r2:ptc:1', 'r2'), { isError: false })
  // The third called root cannot be remembered: observation becomes lossy.
  host.emit('tools/result', innerExec('r3:ptc:1', 'r3'), { isError: false })
  assert.equal(observer.snapshot().overflowed, true)
  startOuter(host, 'r4')
  host.emit('tools/result', outerExec('r4'), { isError: false, content: [] })
  const observation = host.recorded.at(-1)
  assert.equal(observation.type, 'entry.observation')
  assert.equal(observation.state, 'unknown')
  assert.equal(observation.reason, 'observation-incomplete')

  // A new observer with maxTracked 2 loses the third outer start (no start
  // record) and must report unknown, never no-call.
  const host2 = createHost()
  const observer2 = createEntryEvidence(host2.ctx, { recordEvent: host2.recordEvent, maxTracked: 2 })
  startOuter(host2, 's1')
  startOuter(host2, 's2')
  startOuter(host2, 's3')
  host2.emit('tools/result', outerExec('s3'), { isError: false, content: [] })
  assert.equal(host2.recorded.at(-1).state, 'unknown')
  assert.equal(host2.recorded.at(-1).reason, 'start-not-observed')
  host2.emit('tools/result', outerExec('s1'), { isError: false, content: [] })
  assert.equal(host2.recorded.at(-1).state, 'no-call')
  assert.equal(observer2.snapshot().pendingStarts, 1)
  observer.dispose()
  observer2.dispose()
})

test('bounded stores stay within maxTracked across refused and duplicate input', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent, maxTracked: 3 })
  for (let i = 0; i < 20; i += 1) {
    const exec = nativeExec('bounded-call-' + i)
    observer.entered(exec)
    host.emit('tools/result', exec, { isError: false })
    host.emit('tools/result', exec, { isError: false })
  }
  for (let i = 0; i < 20; i += 1) {
    host.emit('tools/result', outerExec('bounded-outer-' + i), { isError: false })
  }
  for (let i = 0; i < 20; i += 1) host.emit('session/event', { id: 'session-1' }, { type: 'tool/call', data: { callId: 'pending-' + i, name: 'run_code' } })
  const snapshot = observer.snapshot()
  for (const key of ['pendingStarts', 'calledRoots', 'entered', 'resultSeen', 'settledOuter']) {
    assert.ok(snapshot[key] <= 3, key + ' is bounded: ' + snapshot[key])
  }
  assert.equal(observer.entered(null), false)
  assert.equal(observer.noteSurface('nope'), false)
  observer.dispose()
})

test('entered and result identities require actual valid host ids and the orchestrator name', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  const invalid = [
    null,
    {},
    { name: 'orchestrator', callId: 'x' },
    { name: 'orchestrator', rootCallId: 'x' },
    { name: 'orchestrator', callId: '', rootCallId: '' },
    { name: 'orchestrator', callId: 'bad id', rootCallId: 'bad id' },
    { name: 'orchestrator', callId: 'x'.repeat(513), rootCallId: 'x'.repeat(513) },
    { name: 'read', callId: 'not-orchestrator', rootCallId: 'not-orchestrator' },
    { name: 'orchestrator', callId: 123, rootCallId: 123 },
    { name: 'orchestrator', callId: 'no-session-here', rootCallId: 'no-session-here' },
    { get name() { throw new Error('boom') } },
  ]
  for (const exec of invalid) assert.equal(observer.entered(exec), false)
  assert.equal(host.recorded.length, 0)

  // A malformed result event is ignored; non-delegation names are ignored.
  host.emit('tools/result', { name: 'orchestrator', callId: 'bad id', rootCallId: 'bad id' }, { isError: true })
  host.emit('tools/result', { name: 'read', callId: 'read-call', rootCallId: 'read-call' }, { isError: false })
  host.emit('tools/result', null, { isError: false })
  assert.equal(host.recorded.length, 0)

  // rootCallId is required and is never synthesised from callId.
  host.emit('tools/result', { name: 'orchestrator', callId: 'missing-root' }, { isError: false })
  assert.equal(host.recorded.length, 0)
  observer.dispose()
})

test('surface proofs are optional, flattened route/state and never blame without proof', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  assert.equal(observer.noteSurface(null), false)
  assert.equal(observer.noteSurface({ route: 'native', state: 'unknown' }), false)
  assert.equal(observer.noteSurface({ route: 'ptc-outer', state: 'own' }), false)
  assert.equal(observer.noteSurface({ route: 'native', state: 'own', extra: 'SECRET_METADATA' }), true)
  assert.deepEqual(host.recorded.at(-1), {
    type: 'entry.surface', layer: 'native', state: 'own', at: host.recorded.at(-1).at,
  })
  assert.equal(host.recorded.at(-1).callId, undefined)
  assert.equal(host.recorded.at(-1).rootCallId, undefined)
  assert.equal(observer.noteSurface({ route: 'native', state: 'own' }), true)
  assert.equal(host.recorded.length, 1, 'duplicate surface proof is deduplicated')

  // The attribution owner's short 'ptc' route normalizes to the inner layer.
  assert.equal(observer.noteSurface({ route: 'ptc', state: 'own' }), true)
  assert.equal(host.recorded.at(-1).layer, 'ptc-inner')
  assert.equal(host.recorded.at(-1).state, 'own')

  assert.equal(observer.noteSurface({
    route: 'ptc-inner', state: 'conflict', callId: 'outer:ptc:1', rootCallId: 'outer',
  }), true)
  assert.deepEqual(host.recorded.at(-1), {
    type: 'entry.surface', layer: 'ptc-inner', state: 'conflict',
    callId: 'outer:ptc:1', rootCallId: 'outer', at: host.recorded.at(-1).at,
  })
  // Invalid ids are omitted rather than fabricated; the root-level proof is kept.
  assert.equal(observer.noteSurface({ route: 'native', state: 'missing', callId: 'bad id', rootCallId: 'bad id' }), true)
  assert.equal(host.recorded.at(-1).state, 'missing')
  assert.equal(Object.hasOwn(host.recorded.at(-1), 'callId'), false)
  assert.equal(Object.hasOwn(host.recorded.at(-1), 'rootCallId'), false)
  // `stale` only exists when the trusted owner says held/current differ.
  assert.equal(observer.noteSurface({ route: 'native', state: 'own', stale: true }), true)
  assert.equal(host.recorded.at(-1).state, 'stale')
  assert.equal(JSON.stringify(host.recorded).includes('SECRET_METADATA'), false)
  const surfaceRecords = host.recorded.length
  // A non-boolean stale value is ignored (state 'own' was already emitted).
  assert.equal(observer.noteSurface({ route: 'native', state: 'own', stale: 'yes' }), true)
  assert.equal(host.recorded.length, surfaceRecords)
  observer.dispose()
})

test('resolveSurface is optional and only a valid non-unknown proof emits, bound to the host call', () => {
  const host = createHost()
  const seen = []
  const observer = createEntryEvidence(host.ctx, {
    recordEvent: host.recordEvent,
    resolveSurface(exec) {
      seen.push(exec)
      return { route: 'ignored-by-exec-proof', state: 'missing' }
    },
  })
  const exec = nativeExec('surface-call')
  host.emit('tools/result', exec, { isError: true, error: { info: { code: 'UNKNOWN_TOOL' } } })
  assert.equal(seen[0], exec)
  const result = host.recorded.find(event => event.type === 'entry.result')
  assert.equal(result.state, 'unavailable')
  const surface = host.recorded.find(event => event.type === 'entry.surface')
  assert.deepEqual({ ...surface, at: undefined }, {
    type: 'entry.surface', sessionId: 'session-1', layer: 'native', state: 'missing',
    callId: 'surface-call', rootCallId: 'surface-call', at: undefined,
  })

  const host2 = createHost()
  const observer2 = createEntryEvidence(host2.ctx, {
    recordEvent: host2.recordEvent,
    resolveSurface() { throw new Error('SECRET_RESOLVER_FAILURE') },
  })
  host2.emit('tools/result', nativeExec('surface-throw'), { isError: true })
  assert.deepEqual(types(host2.recorded), ['entry.result'])
  assert.equal(host2.recorded[0].state, 'unknown')
  assert.equal(JSON.stringify(host2.recorded).includes('SECRET'), false)

  const host3 = createHost()
  const observer3 = createEntryEvidence(host3.ctx, {
    recordEvent: host3.recordEvent,
    resolveSurface() { return { route: 'native', state: 'unknown' } },
  })
  host3.emit('tools/result', nativeExec('surface-unknown'), { isError: true })
  assert.deepEqual(types(host3.recorded), ['entry.result'])
  assert.equal(host3.recorded[0].state, 'unknown')
  observer.dispose()
  observer2.dispose()
  observer3.dispose()
})

test('same call and root ids in two sessions never cross-prove body entry, starts, inner calls or dedupe', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  const a = nativeExec('shared-call', 'shared-root', 'session-1')
  const b = nativeExec('shared-call', 'shared-root', 'session-2')
  assert.equal(observer.entered(a), true)
  assert.equal(observer.entered(b), true, 'same ids in another session are a distinct identity')
  assert.equal(observer.entered(a), false)
  assert.deepEqual(
    host.recorded.filter(event => event.type === 'entry.observed').map(event => event.sessionId),
    ['session-1', 'session-2'],
  )
  host.emit('tools/result', b, { isError: false })
  host.emit('tools/result', a, { isError: false })
  const results = host.recorded.filter(event => event.type === 'entry.result')
  assert.deepEqual(results.map(event => [event.sessionId, event.state]), [
    ['session-2', 'returned'],
    ['session-1', 'returned'],
  ])
  assert.equal(results.length, 2, 'result dedupe is scoped by session')

  // A start observed in session-1 cannot prove session-2's no-call.
  startOuter(host, 'shared-outer', 'session-1')
  host.emit('tools/result', outerExec('shared-outer', 'shared-outer', 'session-2'), { isError: false })
  assert.equal(host.recorded.at(-1).sessionId, 'session-2')
  assert.equal(host.recorded.at(-1).state, 'unknown')
  assert.equal(host.recorded.at(-1).reason, 'start-not-observed')
  host.emit('tools/result', outerExec('shared-outer', 'shared-outer', 'session-1'), { isError: false })
  assert.equal(host.recorded.at(-1).sessionId, 'session-1')
  assert.equal(host.recorded.at(-1).state, 'no-call')

  // An inner orchestrator call seen in session-1 cannot make session-2 "called".
  startOuter(host, 'shared-outer-2', 'session-1')
  host.emit('tools/result', innerExec('shared-outer-2:ptc:1', 'shared-outer-2', 'session-1'), { isError: true })
  host.emit('tools/result', outerExec('shared-outer-2', 'shared-outer-2', 'session-2'), { isError: false })
  assert.equal(host.recorded.at(-1).sessionId, 'session-2')
  assert.equal(host.recorded.at(-1).state, 'unknown')
  host.emit('tools/result', outerExec('shared-outer-2', 'shared-outer-2', 'session-1'), { isError: false })
  assert.equal(host.recorded.at(-1).sessionId, 'session-1')
  assert.equal(host.recorded.at(-1).state, 'called')

  // Same inner ids in another session are neither deduped nor treated as entered.
  host.emit('tools/result', innerExec('shared-outer-2:ptc:1', 'shared-outer-2', 'session-2'), { isError: false })
  const session2Inner = host.recorded.at(-1)
  assert.equal(session2Inner.type, 'entry.result')
  assert.equal(session2Inner.sessionId, 'session-2')
  assert.equal(session2Inner.state, 'unknown')

  // Missing session evidence records nothing and cannot claim no-call.
  host.emit('tools/result', { name: 'orchestrator', callId: 'no-session', rootCallId: 'no-session' }, { isError: false })
  assert.equal(host.recorded.some(event => event.callId === 'no-session'), false)
  host.emit('session/event', null, { type: 'tool/call', data: { callId: 'outer-no-session', name: 'run_code' } })
  host.emit('tools/result', outerExec('outer-no-session'), { isError: false })
  assert.equal(host.recorded.at(-1).state, 'unknown')
  assert.equal(host.recorded.at(-1).reason, 'start-not-observed')
  observer.dispose()
})

test('dispose removes both listeners, clears state and makes entry/surface hooks no-ops', () => {
  const host = createHost()
  const observer = createEntryEvidence(host.ctx, { recordEvent: host.recordEvent })
  const exec = nativeExec('dispose-call')
  observer.entered(exec)
  assert.equal(host.recorded.length, 1)
  observer.dispose()
  observer.dispose()
  assert.equal(host.listeners.get('tools/result')?.size ?? 0, 0)
  assert.equal(host.listeners.get('session/event')?.size ?? 0, 0)
  assert.deepEqual(observer.snapshot(), {
    active: false,
    listening: false,
    pendingStarts: 0,
    calledRoots: 0,
    entered: 0,
    resultSeen: 0,
    settledOuter: 0,
    overflowed: false,
  })
  assert.equal(observer.entered(nativeExec('dispose-call-2')), false)
  assert.equal(observer.noteSurface({ route: 'native', state: 'own' }), false)
  host.emit('tools/result', exec, { isError: false })
  host.emit('tools/result', outerExec('dispose-outer'), { isError: false })
  assert.equal(host.recorded.length, 1)
})

test('a throwing or rejecting recordEvent cannot reach the host or leave a rejection', async () => {
  const host = createHost()
  let mode = 'throw'
  const unhandled = []
  const onUnhandled = reason => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const observer = createEntryEvidence(host.ctx, {
      recordEvent() {
        if (mode === 'throw') throw new Error('SECRET_RECORD_THROW')
        if (mode === 'reject') return Promise.reject(new Error('SECRET_RECORD_REJECT'))
        return undefined
      },
    })
    assert.doesNotThrow(() => observer.entered(nativeExec('broken-record-call')))
    mode = 'reject'
    assert.doesNotThrow(() => observer.entered(nativeExec('rejected-record-call')))
    assert.doesNotThrow(() => host.emit('tools/result', nativeExec('broken-record-call'), { isError: false }))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
    observer.dispose()
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
