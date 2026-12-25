// Standalone delegation-feedback observer tests: fake rc.4 events only, no
// filesystem, fake-model host, timers or network. Sentinels below must never
// appear in a status notice or metadata snapshot.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createDelegationFeedback,
  DELEGATION_FEEDBACK_CONTEXT_NAME,
  DELEGATION_FEEDBACK_LIMITS,
  DELEGATION_FEEDBACK_NOTICE_PREFIX,
  DELEGATION_FEEDBACK_REPEAT_PREFIX,
  DELEGATION_FEEDBACK_REPEAT_THRESHOLD,
} from '../lib/delegation-feedback.js'

const ORCHESTRATOR = 'orchestrator'
const owned = { name: ORCHESTRATOR, marker: 'owned-definition' }
const councilOwned = { name: 'slim_council', marker: 'owned-council-definition' }
const slimOwned = { name: 'slim_auto_delegate', marker: 'owned-slim-definition' }
const SECRET_ARGS = 'SECRET_ARGUMENT_VALUE_NEVER_ECHO'
const SECRET_RESULT = 'SECRET_RESULT_PAYLOAD_NEVER_ECHO'
const SECRET_NEXT = 'SECRET_NEXT_ACTION_NEVER_ECHO'
const SECRET_HOST = 'SECRET_HOST_MESSAGE_NEVER_ECHO'

let nextCall = 0

function createHost({ failOn = [], throwOnOff = false } = {}) {
  const listeners = new Map()
  const failures = new Set(failOn)
  const ctx = {
    on(event, listener) {
      if (failures.has(event)) throw new Error('registration failure SECRET_REGISTRATION')
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      return () => {
        if (throwOnOff) throw new Error('disposal failure SECRET_DISPOSAL')
        listeners.get(event)?.delete(listener)
      }
    },
  }
  function emit(event, ...args) {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
  }
  return {
    ctx,
    emit,
    listenerNames: () => [...listeners.keys()].sort(),
    listenerCount: event => listeners.get(event)?.size ?? 0,
  }
}

function feedbackFor(host, extra = []) {
  return createDelegationFeedback(host.ctx, {
    owned: [{ name: ORCHESTRATOR, definition: owned }, ...extra],
  })
}

function agent(label) {
  return { id: `agent-${label}`, session: { id: `session-${label}` } }
}

function execFor(agentObject, overrides = {}) {
  nextCall += 1
  return {
    name: ORCHESTRATOR,
    definition: owned,
    agent: agentObject,
    arguments: {},
    callId: `call-${nextCall}`,
    rootCallId: `call-${nextCall}`,
    ...overrides,
  }
}

function hostArgsError() {
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: invalid arguments: ${SECRET_HOST}` }],
    error: {
      message: `invalid arguments: ${SECRET_HOST}`,
      info: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
    },
  }
}

function hostFailure(code) {
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${SECRET_HOST}` }],
    error: {
      message: `${SECRET_HOST} denied`,
      ...(code === undefined ? {} : { info: { name: 'PolicyError', code } }),
    },
  }
}

function invalidResult(overrides = {}) {
  return {
    isError: false,
    content: [{ type: 'text', text: `Delegation failed (INVALID_ARGUMENT). ${SECRET_RESULT}` }],
    value: {
      status: 'failed',
      code: 'INVALID_ARGUMENT',
      message: `${SECRET_RESULT} invalid input`,
      field: 'scope',
      nextAction: `${SECRET_NEXT} fix the request`,
      ...overrides,
    },
  }
}

function successResult() {
  return { isError: false, content: [{ type: 'text', text: 'Delegation accepted.' }], value: { status: 'accepted' } }
}

function otherFailureResult(code) {
  return {
    isError: false,
    content: [{ type: 'text', text: `Delegation failed (${code}). ${SECRET_RESULT}` }],
    value: { status: 'failed', code, message: `${SECRET_RESULT} ${code}`, nextAction: SECRET_NEXT },
  }
}

function emitInternalInvalid(fb, host, agentObject, options = {}) {
  const args = options.args ?? { role: 'fixer', prompt: SECRET_ARGS }
  const result = options.result ?? invalidResult()
  const exec = execFor(agentObject, { arguments: args, ...(options.overrides ?? {}) })
  if (options.marked !== false) fb.markEntered(exec)
  host.emit('tools/result', exec, result)
  return exec
}

function emitMarkedSuccess(fb, host, agentObject) {
  const exec = execFor(agentObject)
  fb.markEntered(exec)
  host.emit('tools/result', exec, successResult())
  return exec
}

function userMessageEvent(text, source = { kind: 'user' }) {
  return {
    type: 'user/message',
    data: { role: 'user', source, content: [{ type: 'text', text }] },
  }
}

function humanMessage(text = 'next human turn') {
  return { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

function imageOnlyHumanMessage() {
  return {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'image', source: { type: 'url', url: 'https://example.invalid/image.png' } }],
  }
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

test('public constants and the empty status contract', () => {
  assert.equal(DELEGATION_FEEDBACK_CONTEXT_NAME, 'auto-slim:delegation-feedback')
  assert.equal(DELEGATION_FEEDBACK_NOTICE_PREFIX, 'Auto Slim runtime feedback:')
  assert.equal(DELEGATION_FEEDBACK_REPEAT_PREFIX, 'Auto Slim runtime advisory:')
  assert.equal(DELEGATION_FEEDBACK_REPEAT_THRESHOLD, 3)
  assert.deepEqual(DELEGATION_FEEDBACK_LIMITS, { maxDepth: 10, maxNodes: 256, maxBytes: 8192 })
  assert.equal(Object.isFrozen(DELEGATION_FEEDBACK_LIMITS), true)

  const host = createHost()
  const fb = feedbackFor(host)
  assert.deepEqual(Object.keys(fb).sort(), ['dispose', 'markEntered', 'noteUserTurn', 'snapshot', 'status'])
  const a = agent('empty')
  const before = fb.snapshot()
  assert.equal(fb.status(a), '')
  assert.equal(fb.status(null), '')
  assert.equal(fb.status({}), '')
  assert.deepEqual(fb.snapshot(), before, 'passive reads never create state or counters')
  fb.dispose()
})

test('a context without working registration yields an inert, non-throwing helper', () => {
  const noCtx = createDelegationFeedback(null)
  assert.equal(noCtx.status({}), '')
  assert.equal(noCtx.snapshot().listening, false)
  assert.equal(noCtx.snapshot().sessionListening, false)
  assert.equal(noCtx.snapshot().claimedListening, false)
  assert.equal(noCtx.markEntered({}), true)
  noCtx.dispose()

  const noTools = createHost({ failOn: ['tools/result'] })
  const fb = feedbackFor(noTools)
  assert.equal(fb.snapshot().active, true)
  assert.equal(fb.snapshot().listening, false)
  assert.equal(fb.snapshot().sessionListening, true)
  assert.equal(fb.snapshot().claimedListening, true)
  const a = agent('registration')
  assert.equal(fb.status(a), '')
  assert.equal(fb.markEntered({}), true)
  fb.dispose()
  assert.equal(noTools.listenerCount('session/event'), 0)
  assert.equal(noTools.listenerCount('agent/inbox/claimed'), 0)

  const noSession = createHost({ failOn: ['session/event'] })
  const fb2 = feedbackFor(noSession)
  assert.equal(fb2.snapshot().listening, true)
  assert.equal(fb2.snapshot().sessionListening, false)
  assert.equal(fb2.snapshot().claimedListening, true)
  noSession.emit('tools/result', execFor(a), hostFailure())
  assert.ok(fb2.status(a).includes('did not enter the Auto Slim plugin'))
  fb2.dispose()
  assert.equal(noSession.listenerCount('tools/result'), 0)

  const noClaim = createHost({ failOn: ['agent/inbox/claimed'] })
  const fb3 = feedbackFor(noClaim)
  assert.equal(fb3.snapshot().listening, true)
  assert.equal(fb3.snapshot().sessionListening, true)
  assert.equal(fb3.snapshot().claimedListening, false)
  noClaim.emit('tools/result', execFor(a), hostFailure())
  assert.ok(fb3.status(a).includes('did not enter the Auto Slim plugin'))
  noClaim.emit('agent/inbox/claimed', { agent: a, message: humanMessage('claim without listener'), turn: 1 })
  assert.ok(fb3.status(a).includes('did not enter the Auto Slim plugin'))
  noClaim.emit('session/event', a.session, userMessageEvent('fallback genuine user turn'))
  assert.equal(fb3.status(a), '')
  fb3.dispose()
})

test('attribution needs the name plus exact owned definition or origin chain; foreign, missing and run_code are ignored', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('attribution')
  const b = agent('attribution-origin')

  host.emit('tools/result', execFor(a, { definition: { name: ORCHESTRATOR } }), hostFailure())
  assert.equal(fb.status(a), '', 'same-name foreign definition is not ours')
  host.emit('tools/result', execFor(a, { definition: undefined }), hostFailure())
  assert.equal(fb.status(a), '')
  host.emit('tools/result', { name: ORCHESTRATOR, agent: a, arguments: {} }, hostFailure())
  assert.equal(fb.status(a), '', 'a result without a definition is never attributed')
  host.emit('tools/result', { name: 'run_code', definition: { name: 'run_code' }, agent: a, arguments: {} }, hostArgsError())
  assert.equal(fb.status(a), '')
  host.emit('tools/result', { name: 'run_code', definition: owned, agent: a, arguments: {} }, hostFailure())
  assert.equal(fb.status(a), '', 'the outer run_code transport is excluded even if a definition is reused')
  host.emit('tools/result', execFor(a, { name: 'other' }), hostFailure())
  assert.equal(fb.status(a), '')
  host.emit('tools/result', execFor(null), hostFailure())
  host.emit('tools/result', { ...execFor(a), agent: undefined }, hostFailure())
  assert.equal(fb.status(a), '', 'a result without the actual Agent object is not attributed')
  assert.equal(fb.snapshot().preEntryNotices, 0)

  // Exact definition.
  host.emit('tools/result', execFor(a), hostFailure())
  assert.ok(fb.status(a).includes('did not enter the Auto Slim plugin and started no Auto Slim task.'))

  // Host-derived copies are ours only through their origin chain.
  const chain = { name: ORCHESTRATOR, origin: { name: ORCHESTRATOR, origin: owned } }
  host.emit('tools/result', execFor(b, { definition: chain }), hostFailure('APPROVAL_REJECTED'))
  assert.ok(fb.status(b).includes('APPROVAL_REJECTED'))
  const broken = { name: ORCHESTRATOR }
  Object.defineProperty(broken, 'origin', { get() { throw new Error('SECRET_ORIGIN') } })
  const c = agent('attribution-broken-origin')
  assert.doesNotThrow(() => host.emit('tools/result', execFor(c, { definition: broken }), hostFailure()))
  assert.equal(fb.status(c), '')
  fb.dispose()
})

test('pre-entry feedback identifies only allowlisted structured codes and never echoes text', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('codes')
  const allowed = [
    ['INVALID_ARGS', hostArgsError()],
    ['APPROVAL_REJECTED', hostFailure('APPROVAL_REJECTED')],
    ['APPROVAL_CANCELLED', hostFailure('APPROVAL_CANCELLED')],
    ['APPROVAL_UNAVAILABLE', hostFailure('APPROVAL_UNAVAILABLE')],
  ]
  for (const [code, result] of allowed) {
    host.emit('tools/result', execFor(a, { arguments: { secret: SECRET_ARGS } }), result)
    const text = fb.status(a)
    assert.ok(text.startsWith(`${DELEGATION_FEEDBACK_NOTICE_PREFIX} `))
    assert.ok(text.includes(code))
    assert.ok(text.includes('did not enter the Auto Slim plugin and started no Auto Slim task.'))
    assert.ok(text.includes('Do not resend it unchanged'))
    assert.equal(fb.status(a), text, 'a pending notice is static across reads')
    assert.equal(text.includes(SECRET_HOST), false)
    assert.equal(text.includes(SECRET_ARGS), false)
    for (const word of ['ToolGuard', 'super-code', 'bypass']) assert.equal(text.includes(word), false)
  }

  // A structured code outside the allowlist is never copied into state/status.
  host.emit('tools/result', execFor(a), hostFailure('SECRET_POLICY_CODE'))
  let text = fb.status(a)
  assert.ok(text.includes('the cause is unclassified'))
  assert.equal(text.includes('SECRET_POLICY_CODE'), false)
  assert.equal(text.includes('INVALID_ARGS'), false)
  assert.equal(text.includes(SECRET_HOST), false)
  assert.equal(text.includes('bypass'), false)

  // Text that merely looks like a structured code is never parsed.
  host.emit('tools/result', execFor(a), {
    isError: true,
    content: [{ type: 'text', text: 'denied: INVALID_ARGS APPROVAL_REJECTED SECRET_PLAIN' }],
    error: { message: 'denied: INVALID_ARGS APPROVAL_REJECTED SECRET_PLAIN' },
  })
  text = fb.status(a)
  assert.ok(text.includes('the cause is unclassified'))
  assert.equal(text.includes('INVALID_ARGS'), false)
  assert.equal(text.includes('APPROVAL_REJECTED'), false)
  assert.equal(text.includes('SECRET_PLAIN'), false)

  // An unmarked non-error is not a pre-entry failure: ignore it and keep state.
  const snapshot = fb.snapshot()
  host.emit('tools/result', execFor(a), successResult())
  assert.equal(fb.status(a), text)
  assert.deepEqual(fb.snapshot(), snapshot)
  assert.equal(JSON.stringify(fb.snapshot()).includes(SECRET_RESULT), false)
  fb.dispose()
})

test('the marker uses the actual execution object: clones are pre-entry; marked failures are not; success clears', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('marker')
  const b = agent('marker-other')
  assert.equal(fb.markEntered(null), false)
  assert.equal(fb.markEntered('exec'), false)

  const marked = execFor(a)
  assert.equal(fb.markEntered(marked), true)
  assert.equal(fb.markEntered(marked), false)
  host.emit('tools/result', marked, hostFailure())
  assert.equal(fb.status(a), '', 'a marked host error is not a pre-entry failure')

  const real = execFor(a)
  fb.markEntered(real)
  const clone = { ...real }
  host.emit('tools/result', clone, hostFailure())
  assert.ok(fb.status(a).includes('did not enter the Auto Slim plugin'), 'a non-identical copy carries no marker')

  // A marked failing call does not clear a pending pre-entry notice.
  const failed = execFor(a)
  fb.markEntered(failed)
  host.emit('tools/result', failed, hostFailure())
  assert.ok(fb.status(a).includes('did not enter the Auto Slim plugin'))
  assert.equal(fb.status(b), '', 'per-Agent state is isolated')

  // A success that is only a copy (not the marked object) does not clear it.
  const realSuccess = execFor(a)
  fb.markEntered(realSuccess)
  host.emit('tools/result', { ...realSuccess }, successResult())
  assert.ok(fb.status(a).includes('did not enter the Auto Slim plugin'))
  host.emit('tools/result', realSuccess, successResult())
  assert.equal(fb.status(a), '', 'verified successful owned call clears the pending notice')

  // A success for another Agent cannot clear this Agent's pending notice.
  host.emit('tools/result', execFor(a), hostFailure())
  assert.notEqual(fb.status(a), '')
  emitMarkedSuccess(fb, host, b)
  assert.notEqual(fb.status(a), '')
  emitMarkedSuccess(fb, host, a)
  assert.equal(fb.status(a), '')
  fb.dispose()
})

test('three consecutive identical internal INVALID_ARGUMENT results warn once without echo', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('repeat')
  for (let index = 0; index < 2; index += 1) emitInternalInvalid(fb, host, a)
  assert.equal(fb.status(a), '')
  assert.equal(fb.snapshot().warningsIssued, 0)
  emitInternalInvalid(fb, host, a)
  const warning = fb.status(a)
  assert.ok(warning.startsWith(`${DELEGATION_FEEDBACK_REPEAT_PREFIX} `))
  assert.ok(warning.includes('returned the same deterministic invalid result 3 consecutive times'))
  assert.ok(warning.includes('This notice is advisory only: no call was blocked, cached, or replaced.'))
  assert.equal(fb.snapshot().warningsIssued, 1)
  assert.equal(fb.status(a), warning, 'status is static while the state is unchanged')

  emitInternalInvalid(fb, host, a)
  assert.equal(fb.status(a), warning)
  assert.equal(fb.snapshot().warningsIssued, 1, 'a continuing identical streak warns only once')
  const visible = `${warning}\n${JSON.stringify(fb.snapshot())}`
  for (const sentinel of [SECRET_ARGS, SECRET_RESULT, SECRET_NEXT]) {
    assert.equal(visible.includes(sentinel), false)
  }
  fb.dispose()
})

test('host INVALID_ARGS repeats both the pre-entry notice and one advisory; other host errors never warn', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('host-repeat')
  const args = { role: 'fixer', prompt: SECRET_ARGS }
  for (let index = 0; index < 2; index += 1) {
    host.emit('tools/result', execFor(a, { arguments: args }), hostArgsError())
  }
  const pending = fb.status(a)
  assert.ok(pending.startsWith(DELEGATION_FEEDBACK_NOTICE_PREFIX))
  assert.ok(pending.includes('INVALID_ARGS'))
  assert.equal(pending.includes(DELEGATION_FEEDBACK_REPEAT_PREFIX), false)
  assert.equal(fb.snapshot().warningsIssued, 0)

  host.emit('tools/result', execFor(a, { arguments: args }), hostArgsError())
  const both = fb.status(a)
  assert.ok(both.includes(DELEGATION_FEEDBACK_NOTICE_PREFIX))
  assert.ok(both.includes(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.ok(both.includes('INVALID_ARGS'))
  assert.equal(both.includes(SECRET_HOST), false)
  assert.equal(both.includes(SECRET_ARGS), false)
  assert.equal(fb.snapshot().warningsIssued, 1)
  host.emit('tools/result', execFor(a, { arguments: args }), hostArgsError())
  assert.equal(fb.status(a), both)
  assert.equal(fb.snapshot().warningsIssued, 1)

  // A plain host denial has no deterministic invalid code: only one
  // unclassified notice, never a repetition advisory.
  const b = agent('host-plain')
  for (let index = 0; index < 4; index += 1) {
    host.emit('tools/result', execFor(b, { arguments: args }), hostFailure())
  }
  const plain = fb.status(b)
  assert.ok(plain.includes('the cause is unclassified'))
  assert.ok(plain.includes('did not enter the Auto Slim plugin'))
  assert.equal(plain.includes(DELEGATION_FEEDBACK_REPEAT_PREFIX), false)
  assert.equal(fb.snapshot().warningsIssued, 1)

  // Structured approval codes are allowlisted pre-entry causes, not invalid input.
  const c = agent('host-approval')
  for (let index = 0; index < 4; index += 1) {
    host.emit('tools/result', execFor(c, { arguments: args }), hostFailure('APPROVAL_REJECTED'))
  }
  const approval = fb.status(c)
  assert.ok(approval.includes('APPROVAL_REJECTED'))
  assert.equal(approval.includes(DELEGATION_FEEDBACK_REPEAT_PREFIX), false)
  assert.equal(fb.snapshot().warningsIssued, 1)
  fb.dispose()
})

test('changed result and a verified success reset the streak; prompt-only rewrites keep the structured group', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('reset')
  const argsOne = { role: 'fixer', prompt: 'one' }
  const argsTwo = { role: 'fixer', prompt: 'two' }
  emitInternalInvalid(fb, host, a, { args: argsOne })
  emitInternalInvalid(fb, host, a, { args: argsOne })
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a, { args: argsTwo })
  assert.ok(fb.status(a).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX), 'a prompt-only rewrite keeps the same structured invalid key')
  assert.equal(fb.snapshot().warningsIssued, 1)

  // Same arguments, changed result: reset and count the new result separately.
  const changed = invalidResult({ message: `${SECRET_RESULT} a different deterministic message` })
  emitInternalInvalid(fb, host, a, { args: argsTwo, result: changed })
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a, { args: argsTwo, result: changed })
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a, { args: argsTwo, result: changed })
  assert.ok(fb.status(a).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 2)

  // A verified successful owned call clears the warning and streak.
  emitMarkedSuccess(fb, host, a)
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a)
  emitInternalInvalid(fb, host, a)
  assert.equal(fb.status(a), '')
  assert.equal(fb.snapshot().warningsIssued, 2)
  emitInternalInvalid(fb, host, a)
  assert.ok(fb.status(a).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 3)

  // A non-invalid internal failure is a changed result: it resets the streak
  // but it is never itself a tracked deterministic invalid input.
  const b = agent('other-failure')
  for (let index = 0; index < 4; index += 1) emitInternalInvalid(fb, host, b, { result: otherFailureResult('DISPATCH_FAILED') })
  assert.equal(fb.status(b), '')
  assert.equal(fb.snapshot().warningsIssued, 3)
  emitInternalInvalid(fb, host, b)
  emitInternalInvalid(fb, host, b)
  assert.equal(fb.status(b), '')
  emitInternalInvalid(fb, host, b, { result: otherFailureResult('DISPATCH_FAILED') })
  assert.equal(fb.status(b), '')
  emitInternalInvalid(fb, host, b)
  emitInternalInvalid(fb, host, b)
  emitInternalInvalid(fb, host, b)
  assert.ok(fb.status(b).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 4)

  // A marked host error resets an existing invalid streak and does not
  // become a pre-entry notice (the body was entered).
  const c = agent('marked-error-reset')
  for (let index = 0; index < 3; index += 1) emitInternalInvalid(fb, host, c)
  assert.ok(fb.status(c).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  const failed = execFor(c)
  fb.markEntered(failed)
  host.emit('tools/result', failed, hostFailure())
  assert.equal(fb.status(c), '')
  emitInternalInvalid(fb, host, c)
  emitInternalInvalid(fb, host, c)
  assert.equal(fb.status(c), '')
  fb.dispose()
})

test('fingerprints are canonical, bounded and never track oversized, cyclic or hostile input', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('canonical')
  emitInternalInvalid(fb, host, a, { args: { b: 2, a: { y: 1, x: 2 } } })
  emitInternalInvalid(fb, host, a, { args: { a: { x: 2, y: 1 }, b: 2 } })
  emitInternalInvalid(fb, host, a, { args: { a: { x: 2, y: 1 }, b: 2 } })
  assert.ok(fb.status(a).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX), 'key order is canonicalized')
  fb.dispose()

  const host2 = createHost()
  const fb2 = feedbackFor(host2)
  const limit = DELEGATION_FEEDBACK_LIMITS
  let deep = { leaf: true }
  for (let index = 0; index < limit.maxDepth + 2; index += 1) deep = { next: deep }
  const wide = { list: Array.from({ length: limit.maxNodes + 8 }, (_, index) => index) }
  const big = { prompt: 'x'.repeat(limit.maxBytes + 1) }
  const cyclic = { a: 1 }
  cyclic.self = cyclic
  const hostile = {}
  Object.defineProperty(hostile, 'probe', {
    enumerable: true,
    get() { throw new Error(`${SECRET_ARGS} getter`) },
  })
  const cases = [
    ['deep', { deep }],
    ['wide', wide],
    ['big', big],
    ['cyclic', { cyclic }],
    ['hostile-getter', { hostile }],
  ]
  for (const [label, args] of cases) {
    const agentObject = agent(`bounds-${label}`)
    for (let index = 0; index < 4; index += 1) {
      assert.doesNotThrow(() => emitInternalInvalid(fb2, host2, agentObject, { args }))
    }
    assert.equal(fb2.status(agentObject), '', label)
  }
  const bigResultAgent = agent('bounds-result')
  const bigResult = invalidResult({ message: 'r'.repeat(limit.maxBytes + 1) })
  for (let index = 0; index < 4; index += 1) {
    emitInternalInvalid(fb2, host2, bigResultAgent, { result: bigResult })
  }
  assert.equal(fb2.status(bigResultAgent), '')
  assert.equal(fb2.snapshot().warningsIssued, 0)
  assert.equal(JSON.stringify(fb2.snapshot()).includes(SECRET_ARGS), false)
  fb2.dispose()
})

test('genuine user turns clear only that Agent and reset its streak; synthetic messages do not clear', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('turn')
  const b = agent('turn-other')
  host.emit('tools/result', execFor(a), hostFailure())
  host.emit('tools/result', execFor(b), hostFailure())
  const pendingA = fb.status(a)
  const pendingB = fb.status(b)
  assert.notEqual(pendingA, '')
  assert.notEqual(pendingB, '')

  host.emit('session/event', a.session, userMessageEvent('/council 评审', { kind: 'runtime-context', form: 'snapshot' }))
  assert.equal(fb.status(a), pendingA, 'runtime-context snapshot is synthetic')
  host.emit('session/event', a.session, userMessageEvent('tool notice', { kind: 'user', form: 'notice' }))
  assert.equal(fb.status(a), pendingA, 'a formed user-role notice is synthetic')
  host.emit('session/event', a.session, { type: 'tool/call', data: { name: 'orchestrator' } })
  assert.equal(fb.status(a), pendingA)

  host.emit('session/event', a.session, userMessageEvent('a real new user question'))
  assert.equal(fb.status(a), '')
  assert.equal(fb.status(b), pendingB, 'another Agent is untouched')
  assert.equal(fb.noteUserTurn(b.session), true)
  assert.equal(fb.status(b), '')

  // A warning and its streak reset on a genuine user turn too.
  for (let index = 0; index < 3; index += 1) emitInternalInvalid(fb, host, a)
  assert.ok(fb.status(a).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  host.emit('session/event', a.session, userMessageEvent('next user turn'))
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a)
  emitInternalInvalid(fb, host, a)
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a)
  assert.ok(fb.status(a).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))

  // The post-commit session/event fallback also accepts an image-only human message.
  host.emit('tools/result', execFor(a), hostFailure())
  assert.notEqual(fb.status(a), '')
  host.emit('session/event', a.session, { type: 'user/message', data: imageOnlyHumanMessage() })
  assert.equal(fb.status(a), '')

  // The manual convenience accepts the actual Agent object as well as its Session.
  host.emit('tools/result', execFor(a), hostFailure())
  assert.notEqual(fb.status(a), '')
  assert.equal(fb.noteUserTurn(a), true)
  assert.equal(fb.status(a), '')
  assert.equal(fb.noteUserTurn(a), false)
  fb.dispose()
})

test('first verified placeholder refusal advises correction instead of prompt-only retries', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('placeholder')
  const args = { role: 'explorer', prompt: SECRET_ARGS, childId: '', pipeline: [] }
  const refusal = invalidResult({ field: 'childId' })
  emitInternalInvalid(fb, host, a, { args, result: refusal })
  const first = fb.status(a)
  assert.match(first, /refused for `childId` before delegation/)
  assert.match(first, /Do not resend the same invalid input, even with a rewritten prompt/)
  assert.match(first, /omit unused childId and pipeline/)
  assert.match(first, /keep the intent and use the verified childId/)
  assert.equal(fb.snapshot().warningsIssued, 0, 'generic repeat streak still uses its normal threshold')
  assert.ok(!first.includes(SECRET_ARGS) && !first.includes(SECRET_RESULT) && !first.includes(SECRET_NEXT))
  emitInternalInvalid(fb, host, a, { args: { ...args, prompt: 'A different prompt' }, result: refusal })
  assert.equal(fb.status(a), first)
  emitInternalInvalid(fb, host, a, { args: { pipeline: [] }, result: invalidResult({ field: 'pipeline' }) })
  assert.match(fb.status(a), /refused for `pipeline` before delegation/)
  const corrected = execFor(a, { arguments: { role: 'explorer', prompt: SECRET_ARGS } })
  fb.markEntered(corrected)
  host.emit('tools/result', corrected, successResult())
  assert.equal(fb.status(a), '')
  fb.dispose()
})

test('functional invalid identity ignores per-call host metadata and synthetic user-role notices', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('metadata')
  const args = { role: 'explorer', intent: 'spawn', prompt: 'repeat prompt', childId: 'not-a-child', description: 'repeat' }
  const value = {
    status: 'failed', code: 'INVALID_ARGUMENT', message: 'same invalid message',
    field: 'childId', nextAction: 'same next action',
  }
  const content = [{ type: 'text', text: 'Delegation failed (INVALID_ARGUMENT). Field: childId' }]
  for (let index = 0; index < 3; index += 1) {
    const exec = execFor(a, { arguments: args })
    fb.markEntered(exec)
    const result = {
      isError: false,
      value,
      content,
      // Host rc.4 repeat-tool-reminder adds a fresh user-role context with a
      // random id on the third identical model-direct call; meta/extra fields
      // simulate other per-call transport metadata.
      additionalContexts: [{
        id: `reminder-${index}`,
        role: 'user',
        content: [{ type: 'text', text: `SECRET_REMINDER_${index}` }],
        source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'orchestrator x 3' },
      }],
      meta: { transportCall: index },
      transportExtra: `per-call-${index}`,
    }
    host.emit('tools/result', exec, result)
    if (index < 2) {
      assert.equal(fb.status(a), '', 'no advisory before the threshold')
      // Synthetic user-role snapshots/notices between the calls must not reset the streak.
      host.emit('session/event', a.session, userMessageEvent('runtime context', { kind: 'runtime-context', form: 'snapshot' }))
      host.emit('session/event', a.session, userMessageEvent('repeat reminder', { kind: 'repeat-tool-reminder', form: 'notice' }))
    }
  }
  const warning = fb.status(a)
  assert.ok(warning.startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX), 'per-call host metadata must not reset the functional fingerprint')
  assert.ok(warning.includes('3 consecutive times'))
  assert.equal(fb.snapshot().warningsIssued, 1)
  assert.equal(warning.includes('SECRET_REMINDER'), false)
  assert.equal(warning.includes('per-call-'), false)

  // Fresh transport metadata on a further identical functional result keeps the single advisory.
  const extraExec = execFor(a, { arguments: args })
  fb.markEntered(extraExec)
  host.emit('tools/result', extraExec, {
    isError: false, value, content,
    additionalContexts: [{
      id: 'reminder-again', role: 'user', content: [{ type: 'text', text: 'SECRET_REMINDER_AGAIN' }],
      source: { kind: 'repeat-tool-reminder' },
    }],
    meta: { transportCall: 99 },
  })
  assert.equal(fb.status(a), warning)
  assert.equal(fb.snapshot().warningsIssued, 1)

  // The stable rendered correction is part of the functional result: changing it resets.
  const changedExec = execFor(a, { arguments: args })
  fb.markEntered(changedExec)
  host.emit('tools/result', changedExec, {
    isError: false, value,
    content: [{ type: 'text', text: 'Delegation failed (INVALID_ARGUMENT). A changed rendered correction.' }],
  })
  assert.equal(fb.status(a), '', 'changed rendered correction is a changed result')
  fb.dispose()
})

test('host INVALID_ARGS keeps structured code and message hints but ignores transport metadata', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('host-metadata')
  const args = { role: 'explorer', prompt: 'host repeat' }
  for (let index = 0; index < 3; index += 1) {
    const result = hostArgsError()
    result.additionalContexts = [{
      id: `host-context-${index}`, role: 'user', content: [{ type: 'text', text: 'SECRET_HOST_REMINDER' }],
      source: { kind: 'repeat-tool-reminder', form: 'notice' },
    }]
    result.meta = { transport: index }
    host.emit('tools/result', execFor(a, { arguments: args }), result)
  }
  const both = fb.status(a)
  assert.ok(both.includes(DELEGATION_FEEDBACK_NOTICE_PREFIX))
  assert.ok(both.includes(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.ok(both.includes('INVALID_ARGS'))
  assert.equal(both.includes('SECRET_HOST_REMINDER'), false)
  assert.equal(fb.snapshot().warningsIssued, 1)

  // Changed structured host hints/message are a changed functional result.
  const changed = hostArgsError()
  changed.error = { ...changed.error, message: `invalid arguments: ${SECRET_HOST} changed hint` }
  changed.content = [{ type: 'text', text: `Error: invalid arguments: ${SECRET_HOST} changed hint` }]
  host.emit('tools/result', execFor(a, { arguments: args }), changed)
  const afterChange = fb.status(a)
  assert.ok(afterChange.includes(DELEGATION_FEEDBACK_NOTICE_PREFIX))
  assert.equal(afterChange.includes(DELEGATION_FEEDBACK_REPEAT_PREFIX), false, 'changed host hint resets the repeat streak')
  host.emit('tools/result', execFor(a, { arguments: args }), changed)
  assert.equal(fb.status(a).includes(DELEGATION_FEEDBACK_REPEAT_PREFIX), false)
  host.emit('tools/result', execFor(a, { arguments: args }), changed)
  assert.ok(fb.status(a).includes(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 2)
  fb.dispose()
})

test('PTC origin-derived inner calls attribute; outer run_code is ignored; a later valid inner call clears the warning', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('ptc')
  const b = agent('ptc-outer-error')
  const runCodeDefinition = { name: 'run_code', marker: 'outer-definition' }
  const origin = { name: ORCHESTRATOR, origin: owned }
  const parent = { token: Symbol('outer-execution') }
  function innerExec(agentObject, index) {
    return execFor(agentObject, {
      name: ORCHESTRATOR,
      definition: origin,
      arguments: { role: 'fixer', prompt: SECRET_ARGS },
      parent,
      callId: `outer:ptc:${index}`,
      rootCallId: 'outer',
    })
  }
  for (let index = 0; index < 3; index += 1) {
    const exec = innerExec(a, index)
    fb.markEntered(exec)
    host.emit('tools/result', exec, invalidResult())
  }
  const warning = fb.status(a)
  assert.ok(warning.startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))

  // The outer run_code execution succeeds after the program caught the
  // failures. It is not an owned call and must not clear or alter the warning.
  const outerSuccess = { isError: false, content: [{ type: 'text', text: 'SECRET_PTC_OUTPUT' }], value: 'SECRET_PTC_OUTPUT' }
  host.emit('tools/result', {
    name: 'run_code',
    definition: runCodeDefinition,
    agent: a,
    arguments: { code: 'SECRET_PTC_CODE' },
    callId: 'outer',
    rootCallId: 'outer',
  }, outerSuccess)
  assert.equal(fb.status(a), warning)

  // A later valid inner call in that same outer program clears the stale warning.
  const valid = innerExec(a, 3)
  fb.markEntered(valid)
  host.emit('tools/result', valid, successResult())
  assert.equal(fb.status(a), '')
  host.emit('tools/result', {
    name: 'run_code',
    definition: runCodeDefinition,
    agent: a,
    arguments: { code: 'SECRET_PTC_CODE' },
    callId: 'outer',
    rootCallId: 'outer',
  }, outerSuccess)
  assert.equal(fb.status(a), '')

  // An outer run_code error (even with an allowlisted host code) is never
  // taken as a pre-entry failure of the inner orchestrator binding.
  host.emit('tools/result', {
    name: 'run_code',
    definition: runCodeDefinition,
    agent: b,
    arguments: { code: SECRET_ARGS },
    callId: 'outer-b',
    rootCallId: 'outer-b',
  }, hostArgsError())
  assert.equal(fb.status(b), '')
  assert.equal(fb.snapshot().preEntryNotices, 0)
  fb.dispose()
})

test('listener faults are contained, results are unmodified, and only the three observation events are registered', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  assert.deepEqual(host.listenerNames(), ['agent/inbox/claimed', 'session/event', 'tools/result'])
  assert.equal(host.listenerCount('agent/inbox/claimed'), 1)
  assert.equal(host.listenerCount('session/event'), 1)
  assert.equal(host.listenerCount('tools/result'), 1)
  const a = agent('hostile')

  const throwingName = {}
  Object.defineProperty(throwingName, 'name', { get() { throw new Error('SECRET_HOSTILE') } })
  assert.doesNotThrow(() => host.emit('tools/result', throwingName, hostFailure()))
  const noError = execFor(a)
  const resultWithoutError = { isError: true }
  Object.defineProperty(resultWithoutError, 'error', { get() { throw new Error('SECRET_HOSTILE') } })
  assert.doesNotThrow(() => host.emit('tools/result', noError, resultWithoutError))
  assert.ok(fb.status(a).includes('the cause is unclassified'))

  const throwingIsError = execFor(a)
  const resultWithThrowingFlag = {}
  Object.defineProperty(resultWithThrowingFlag, 'isError', { get() { throw new Error('SECRET_HOSTILE') } })
  assert.doesNotThrow(() => host.emit('tools/result', throwingIsError, resultWithThrowingFlag))

  const badArgs = execFor(a)
  Object.defineProperty(badArgs, 'arguments', { get() { throw new Error('SECRET_HOSTILE') } })
  fb.markEntered(badArgs)
  assert.doesNotThrow(() => host.emit('tools/result', badArgs, invalidResult()))
  assert.equal(fb.status(a), '', 'unhashable hostile arguments never create a warning')

  const frozenResult = deepFreeze(invalidResult())
  const frozenBefore = JSON.stringify(frozenResult)
  const frozenExec = execFor(a)
  fb.markEntered(frozenExec)
  assert.doesNotThrow(() => host.emit('tools/result', frozenExec, frozenResult))
  assert.equal(JSON.stringify(frozenResult), frozenBefore)
  assert.equal(frozenResult.isError, false)
  assert.equal(frozenResult.value.code, 'INVALID_ARGUMENT')
  assert.equal(fb.status(a), '')

  // The helper returns nothing from the observer and adds no other event hooks.
  assert.deepEqual(host.listenerNames(), ['agent/inbox/claimed', 'session/event', 'tools/result'])
  fb.dispose()
})

test('dispose is idempotent, removes listeners, clears state and contains a throwing disposer', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('dispose')
  host.emit('tools/result', execFor(a), hostFailure())
  assert.notEqual(fb.status(a), '')
  const before = fb.snapshot()
  assert.equal(before.active, true)
  assert.equal(before.listening, true)
  assert.equal(before.sessionListening, true)
  assert.equal(before.claimedListening, true)
  assert.doesNotThrow(() => fb.dispose())
  assert.doesNotThrow(() => fb.dispose())
  assert.equal(fb.status(a), '')
  assert.equal(host.listenerCount('tools/result'), 0)
  assert.equal(host.listenerCount('session/event'), 0)
  assert.equal(host.listenerCount('agent/inbox/claimed'), 0)
  assert.equal(fb.markEntered({}), false)
  assert.equal(fb.noteUserTurn(a.session), false)
  assert.doesNotThrow(() => host.emit('tools/result', execFor(a), hostArgsError()))
  assert.doesNotThrow(() => host.emit('agent/inbox/claimed', { agent: a, message: humanMessage('after dispose'), turn: 1 }))
  assert.equal(fb.status(a), '')
  assert.deepEqual(fb.snapshot(), {
    active: false,
    listening: false,
    sessionListening: false,
    claimedListening: false,
    preEntryNotices: before.preEntryNotices,
    invalidResults: before.invalidResults,
    warningsIssued: before.warningsIssued,
  })

  const throwingOff = createHost({ throwOnOff: true })
  const fb2 = feedbackFor(throwingOff)
  const b = agent('dispose-throws')
  throwingOff.emit('tools/result', execFor(b), hostFailure())
  assert.notEqual(fb2.status(b), '')
  assert.doesNotThrow(() => fb2.dispose())
  assert.equal(fb2.status(b), '')
  assert.equal(fb2.snapshot().active, false)
  assert.doesNotThrow(() => throwingOff.emit('tools/result', execFor(b), hostArgsError()))
  assert.equal(fb2.status(b), '')
})

test('agent/inbox/claimed clears the actual claimed agent immediately, including image-only human messages', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('claimed')
  const b = agent('claimed-other')
  host.emit('tools/result', execFor(a), hostFailure())
  host.emit('tools/result', execFor(b), hostFailure())
  const pendingA = fb.status(a)
  const pendingB = fb.status(b)
  assert.notEqual(pendingA, '')
  assert.notEqual(pendingB, '')

  // A structurally similar Agent copy is not the actual claimed agent.
  host.emit('agent/inbox/claimed', { agent: { ...a }, message: humanMessage('copy claim'), turn: 1 })
  assert.equal(fb.status(a), pendingA)
  assert.equal(fb.status(b), pendingB)

  // Claiming for another actual agent clears only that agent.
  host.emit('agent/inbox/claimed', { agent: b, message: humanMessage('other claim'), turn: 1 })
  assert.equal(fb.status(b), '')
  assert.equal(fb.status(a), pendingA)

  // The host-verified payload clears the actual agent immediately, before any
  // prompt build or runtime-context status read.
  host.emit('agent/inbox/claimed', { agent: a, message: humanMessage('new human turn'), turn: 2 })
  assert.equal(fb.status(a), '', 'claimed human message resets immediately')

  // Image-only genuine human message: no text block, still resets.
  host.emit('tools/result', execFor(a), hostFailure())
  assert.notEqual(fb.status(a), '')
  host.emit('agent/inbox/claimed', { agent: a, message: imageOnlyHumanMessage(), turn: 3 })
  assert.equal(fb.status(a), '')
  fb.dispose()
})

test('claimed synthetic notices never reset; genuine claims reset the invalid streak and image-only counts', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('claimed-synthetic')
  for (let index = 0; index < 3; index += 1) emitInternalInvalid(fb, host, a)
  const warning = fb.status(a)
  assert.ok(warning.startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))

  const syntheticSources = [
    ['runtime-context', { kind: 'runtime-context', form: 'snapshot', sections: [] }],
    ['agent-message', { kind: 'agent-message' }],
    ['agent-message-relay', { kind: 'agent-message', form: 'relay' }],
    ['repeat-tool-reminder', { kind: 'repeat-tool-reminder', form: 'notice', summary: 'orchestrator x 3' }],
    ['user-form-notice', { kind: 'user', form: 'notice', summary: 'synthetic' }],
    ['user-form-snapshot', { kind: 'user', form: 'snapshot', sections: [] }],
  ]
  for (const [label, source] of syntheticSources) {
    host.emit('agent/inbox/claimed', {
      agent: a,
      message: { role: 'user', source, content: [{ type: 'text', text: `synthetic ${label}` }] },
      turn: 1,
    })
    assert.equal(fb.status(a), warning, `${label} notice must not reset the advisory`)
  }
  host.emit('agent/inbox/claimed', {
    agent: a,
    message: { role: 'assistant', source: { kind: 'user' }, content: [{ type: 'text', text: 'not a user message' }] },
    turn: 1,
  })
  assert.equal(fb.status(a), warning, 'a non-user role must not reset the advisory')

  // A genuine human claim clears the warning and its streak.
  host.emit('agent/inbox/claimed', { agent: a, message: humanMessage('genuine human text'), turn: 2 })
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a)
  emitInternalInvalid(fb, host, a)
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a)
  assert.ok(fb.status(a).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))

  // Image-only claimed message resets a warning and its streak too.
  host.emit('agent/inbox/claimed', { agent: a, message: imageOnlyHumanMessage(), turn: 3 })
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a)
  emitInternalInvalid(fb, host, a)
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a)
  assert.ok(fb.status(a).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  fb.dispose()
})
test('the definition descriptor may carry its own name and a second owned tool is supported', () => {
  const host = createHost()
  const fb = createDelegationFeedback(host.ctx, { owned: [owned, councilOwned] })
  const a = agent('council')
  host.emit('tools/result', execFor(a, { name: 'slim_council', definition: councilOwned }), hostFailure('APPROVAL_UNAVAILABLE'))
  assert.ok(fb.status(a).includes('APPROVAL_UNAVAILABLE'))
  host.emit('tools/result', execFor(a, { name: 'slim_council', definition: owned }), hostFailure('APPROVAL_REJECTED'))
  assert.ok(fb.status(a).includes('APPROVAL_UNAVAILABLE'), 'a different owned name cannot borrow another name\'s definition')
  fb.dispose()
})

test('legacy orchestrator structured INVALID_ARGUMENT groups prompt-only rewrites by field and malformed shape until corrected', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('legacy-group')
  const childError = invalidResult({
    field: 'childId',
    message: 'childId must be a non-empty string when supplied',
    nextAction: 'Omit childId if starting a new ordinary delegation or a pipeline; to target an existing child, pass its verified childId instead.',
  })
  const prompts = ['first task', 'second rewritten task', 'third rewritten task']
  for (let index = 0; index < prompts.length; index += 1) {
    emitInternalInvalid(fb, host, a, { args: { role: 'fixer', prompt: prompts[index], childId: '' }, result: childError })
    if (index < 2) {
      assert.equal(fb.status(a).includes('3 consecutive times'), false, 'no repetition advisory before the threshold')
      assert.match(fb.status(a), /refused for `childId` before delegation/)
    }
  }
  const warning = fb.status(a)
  assert.ok(warning.includes(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.ok(warning.includes('3 consecutive times'))
  assert.match(warning, /refused for `childId` before delegation/)
  assert.equal(fb.snapshot().warningsIssued, 1)
  assert.equal(warning.includes(SECRET_ARGS), false)
  for (const prompt of prompts) assert.equal(warning.includes(prompt), false)

  // A continuing prompt-only rewrite keeps the same single advisory.
  emitInternalInvalid(fb, host, a, { args: { role: 'fixer', prompt: 'fourth task wording', childId: '' }, result: childError })
  assert.equal(fb.status(a), warning)
  assert.equal(fb.snapshot().warningsIssued, 1)

  // A verified successful (corrected) call clears immediately; the next
  // invalid call starts a fresh streak instead of inheriting the old one.
  emitMarkedSuccess(fb, host, a)
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a, { args: { role: 'fixer', prompt: 'fresh invalid attempt', childId: '' }, result: childError })
  assert.equal(fb.status(a).includes('3 consecutive times'), false)
  assert.equal(fb.snapshot().warningsIssued, 1)
  emitMarkedSuccess(fb, host, a)
  assert.equal(fb.status(a), '')
  fb.dispose()
})

test('legacy pipeline and scope INVALID_ARGUMENT results group prompt-only rewrites but not changed shapes', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const pipelineError = invalidResult({
    field: 'pipeline',
    message: 'pipeline stage 2 must be { role, prompt } with non-empty strings',
    nextAction: 'Give every pipeline stage non-empty role and prompt strings.',
  })
  const a = agent('legacy-pipeline')
  const args = (topPrompt, stagePrompt) => ({
    prompt: topPrompt,
    pipeline: [{ role: 'fixer', prompt: 'stage one wording' }, { role: 'explorer', prompt: stagePrompt }],
  })
  emitInternalInvalid(fb, host, a, { args: args('top one', 'stage two A'), result: pipelineError })
  emitInternalInvalid(fb, host, a, { args: args('top two', 'stage two B'), result: pipelineError })
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a, { args: args('top three', 'stage two C'), result: pipelineError })
  assert.ok(fb.status(a).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 1)

  // A changed stage prompt shape (missing prompt) is a different malformed
  // shape: it clears the warning and starts a new group.
  const missingStagePrompt = { prompt: 'top four', pipeline: [{ role: 'fixer', prompt: 'stage' }, { role: 'explorer' }] }
  emitInternalInvalid(fb, host, a, { args: missingStagePrompt, result: pipelineError })
  assert.equal(fb.status(a), '', 'a changed pipeline stage shape resets the warning')
  emitInternalInvalid(fb, host, a, { args: { ...missingStagePrompt, prompt: 'top five' }, result: pipelineError })
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a, { args: { ...missingStagePrompt, prompt: 'top six' }, result: pipelineError })
  assert.ok(fb.status(a).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 2)

  const c = agent('legacy-scope')
  const scopeError = invalidResult({
    field: 'scope',
    message: 'scope must be an array of strings when supplied',
    nextAction: 'Provide an array of path strings for scope or omit scope.',
  })
  for (const [index, prompt] of ['scope rewrite one', 'scope rewrite two', 'scope rewrite three'].entries()) {
    emitInternalInvalid(fb, host, c, { args: { role: 'fixer', prompt, scope: 'not-an-array' }, result: scopeError })
    if (index < 2) assert.equal(fb.status(c), '')
  }
  assert.ok(fb.status(c).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 3)
  fb.dispose()
})

test('slim_auto_delegate malformed role, prompt, scope and legacy argument errors group by structured field and shape', () => {
  const host = createHost()
  const fb = feedbackFor(host, [{ name: 'slim_auto_delegate', definition: slimOwned }])
  const emitSlim = (target, args, result) => emitInternalInvalid(fb, host, target, {
    args, result, overrides: { name: 'slim_auto_delegate', definition: slimOwned },
  })

  const roleAgent = agent('slim-role')
  const roleError = invalidResult({
    field: 'role',
    message: 'role must name an enabled specialist role',
    nextAction: 'Provide an enabled specialist role.',
  })
  const rolePrompts = ['role task one', 'role task two', 'role task three']
  for (let index = 0; index < rolePrompts.length; index += 1) {
    emitSlim(roleAgent, { role: '', prompt: rolePrompts[index] }, roleError)
    if (index < 2) assert.equal(fb.status(roleAgent), '')
  }
  const roleWarning = fb.status(roleAgent)
  assert.ok(roleWarning.startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 1)
  for (const prompt of rolePrompts) assert.equal(roleWarning.includes(prompt), false)
  // Blank role and non-blank role are different malformed shapes.
  emitSlim(roleAgent, { role: 'not-a-role', prompt: 'role task four' }, roleError)
  assert.equal(fb.status(roleAgent), '', 'non-blank role shape is distinct from blank role')
  assert.equal(fb.snapshot().warningsIssued, 1)

  const promptAgent = agent('slim-prompt')
  const promptError = invalidResult({
    field: 'prompt',
    message: 'prompt must be a non-empty complete task',
    nextAction: 'Provide a non-empty complete task in prompt.',
  })
  emitSlim(promptAgent, { role: 'fixer', prompt: '' }, promptError)
  emitSlim(promptAgent, { role: 'fixer', prompt: '  \n\t ' }, promptError)
  assert.equal(fb.status(promptAgent), '', 'two blank prompt shapes do not warn yet')
  emitSlim(promptAgent, { role: 'fixer', prompt: 'A valid task prompt' }, promptError)
  assert.equal(fb.status(promptAgent), '', 'a valid prompt is distinguishable from a blank prompt and resets the streak')
  assert.equal(fb.snapshot().warningsIssued, 1)
  emitSlim(promptAgent, { role: 'fixer', prompt: '' }, promptError)
  emitSlim(promptAgent, { role: 'fixer', prompt: '   ' }, promptError)
  assert.equal(fb.status(promptAgent), '')
  emitSlim(promptAgent, { role: 'fixer', prompt: '' }, promptError)
  assert.ok(fb.status(promptAgent).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 2)

  const scopeAgent = agent('slim-scope')
  const scopeError = invalidResult({
    field: 'scope',
    message: 'scope must be an array of path strings when supplied',
    nextAction: 'Provide scope as an array of path strings or omit scope.',
  })
  const scopePrompts = ['scope task one', 'scope task two', 'scope task three']
  for (let index = 0; index < scopePrompts.length; index += 1) {
    emitSlim(scopeAgent, { role: 'fixer', prompt: scopePrompts[index], scope: 'not-an-array' }, scopeError)
    if (index < 2) assert.equal(fb.status(scopeAgent), '')
  }
  assert.ok(fb.status(scopeAgent).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 3)

  const legacyAgent = agent('slim-legacy')
  const legacyError = invalidResult({
    field: 'intent',
    message: 'legacy delegation argument intent is not supported by slim_auto_delegate',
    nextAction: 'Remove legacy arguments such as intent; pass only role, prompt and optional scope.',
  })
  const legacyPrompts = ['legacy task one', 'legacy task two', 'legacy task three']
  for (let index = 0; index < legacyPrompts.length; index += 1) {
    emitSlim(legacyAgent, { role: 'fixer', prompt: legacyPrompts[index], intent: 'append' }, legacyError)
    if (index < 2) assert.equal(fb.status(legacyAgent), '')
  }
  const legacyWarning = fb.status(legacyAgent)
  assert.ok(legacyWarning.startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 4)
  // A different malformed legacy intent shape resets the group.
  emitSlim(legacyAgent, { role: 'fixer', prompt: 'legacy task four', intent: 7 }, legacyError)
  assert.equal(fb.status(legacyAgent), '')
  assert.equal(fb.snapshot().warningsIssued, 4)
  assert.equal(JSON.stringify(fb.snapshot()).includes('legacy task'), false)
  fb.dispose()
})

test('structured grouping separates fields, malformed shapes and owned tool definitions', () => {
  const host = createHost()
  const fb = feedbackFor(host, [{ name: 'slim_auto_delegate', definition: slimOwned }])
  const emitStructured = (target, tool, args, field) => emitInternalInvalid(fb, host, target, {
    args,
    result: invalidResult({
      field,
      message: `same deterministic message for ${field}`,
      nextAction: `same deterministic correction for ${field}`,
    }),
    ...(tool === 'slim_auto_delegate' ? { overrides: { name: 'slim_auto_delegate', definition: slimOwned } } : {}),
  })

  const fieldAgent = agent('group-field')
  emitStructured(fieldAgent, ORCHESTRATOR, { role: 'fixer', prompt: 'field one', scope: 'nope' }, 'scope')
  emitStructured(fieldAgent, ORCHESTRATOR, { role: 'fixer', prompt: 'field two', scope: 'nope' }, 'scope')
  assert.equal(fb.status(fieldAgent), '')
  emitStructured(fieldAgent, ORCHESTRATOR, { role: 'fixer', prompt: 'field three', scope: 'nope' }, 'childId')
  assert.equal(fb.status(fieldAgent), '', 'a different invalid field starts a new group')
  emitStructured(fieldAgent, ORCHESTRATOR, { role: 'fixer', prompt: 'field four', scope: 'nope' }, 'childId')
  assert.equal(fb.status(fieldAgent), '')
  emitStructured(fieldAgent, ORCHESTRATOR, { role: 'fixer', prompt: 'field five', scope: 'nope' }, 'childId')
  assert.ok(fb.status(fieldAgent).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 1)

  const shapeAgent = agent('group-shape')
  emitStructured(shapeAgent, ORCHESTRATOR, { role: 'fixer', prompt: 'shape one', childId: 7 }, 'childId')
  emitStructured(shapeAgent, ORCHESTRATOR, { role: 'fixer', prompt: 'shape two', childId: 7 }, 'childId')
  assert.equal(fb.status(shapeAgent), '')
  emitStructured(shapeAgent, ORCHESTRATOR, { role: 'fixer', prompt: 'shape three', childId: '' }, 'childId')
  assert.equal(fb.status(shapeAgent).includes('3 consecutive times'), false, 'a different malformed childId shape starts a new group')
  emitStructured(shapeAgent, ORCHESTRATOR, { role: 'fixer', prompt: 'shape four', childId: '' }, 'childId')
  assert.equal(fb.status(shapeAgent).includes('3 consecutive times'), false)
  emitStructured(shapeAgent, ORCHESTRATOR, { role: 'fixer', prompt: 'shape five', childId: '' }, 'childId')
  assert.ok(fb.status(shapeAgent).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 2)

  const toolAgent = agent('group-tool')
  emitStructured(toolAgent, ORCHESTRATOR, { role: '', prompt: 'tool one' }, 'role')
  emitStructured(toolAgent, ORCHESTRATOR, { role: '', prompt: 'tool two' }, 'role')
  assert.equal(fb.status(toolAgent), '')
  emitStructured(toolAgent, 'slim_auto_delegate', { role: '', prompt: 'tool three' }, 'role')
  assert.equal(fb.status(toolAgent), '', 'the same field and shape under another owned tool starts a new group')
  emitStructured(toolAgent, 'slim_auto_delegate', { role: '', prompt: 'tool four' }, 'role')
  assert.equal(fb.status(toolAgent), '')
  emitStructured(toolAgent, 'slim_auto_delegate', { role: '', prompt: 'tool five' }, 'role')
  assert.ok(fb.status(toolAgent).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 3)
  fb.dispose()
})

test('structured grouping includes operation intent and falls back conservatively without reliable structure', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('intent-group')
  const pipelineIntentError = invalidResult({
    field: 'pipeline',
    message: 'pipeline cannot be combined with this intent',
    nextAction: 'Omit pipeline for this intent.',
  })
  emitInternalInvalid(fb, host, a, { args: { role: 'fixer', prompt: 'intent one', intent: 'append', pipeline: {} }, result: pipelineIntentError })
  emitInternalInvalid(fb, host, a, { args: { role: 'fixer', prompt: 'intent two', intent: 'append', pipeline: {} }, result: pipelineIntentError })
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a, { args: { role: 'fixer', prompt: 'intent three', intent: 'continue', pipeline: {} }, result: pipelineIntentError })
  assert.equal(fb.status(a), '', 'a changed intent starts a new group with identical message and nextAction')
  emitInternalInvalid(fb, host, a, { args: { role: 'fixer', prompt: 'intent four', intent: 'continue', pipeline: {} }, result: pipelineIntentError })
  assert.equal(fb.status(a), '')
  emitInternalInvalid(fb, host, a, { args: { role: 'fixer', prompt: 'intent five', intent: 'continue', pipeline: {} }, result: pipelineIntentError })
  assert.ok(fb.status(a).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 1)

  // A structured field without a reliable nextAction keeps full identity:
  // prompt rewrites are different identities there.
  const b = agent('missing-next-action')
  const noNextAction = invalidResult({ field: 'scope', nextAction: undefined })
  for (const prompt of ['fallback one', 'fallback two', 'fallback three']) {
    emitInternalInvalid(fb, host, b, { args: { role: 'fixer', prompt }, result: noNextAction })
  }
  assert.equal(fb.status(b), '', 'without nextAction prompt rewrites stay distinct')
  assert.equal(fb.snapshot().warningsIssued, 1)
  for (const prompt of ['stable prompt', 'stable prompt']) {
    emitInternalInvalid(fb, host, b, { args: { role: 'fixer', prompt }, result: noNextAction })
  }
  assert.equal(fb.status(b), '')
  emitInternalInvalid(fb, host, b, { args: { role: 'fixer', prompt: 'stable prompt' }, result: noNextAction })
  assert.ok(fb.status(b).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 2)

  // A result without a structured field also keeps full identity.
  const c = agent('missing-field')
  const noField = invalidResult({ field: undefined })
  for (const prompt of ['no field one', 'no field two', 'no field three']) {
    emitInternalInvalid(fb, host, c, { args: { role: 'fixer', prompt }, result: noField })
  }
  assert.equal(fb.status(c), '')
  assert.equal(fb.snapshot().warningsIssued, 2)

  // The structured contract needs field and nextAction; message is optional.
  const d = agent('no-message')
  const noMessage = {
    isError: false,
    content: [{ type: 'text', text: 'Delegation failed (INVALID_ARGUMENT). Field: scope' }],
    value: { status: 'failed', code: 'INVALID_ARGUMENT', field: 'scope', nextAction: 'Correct scope.' },
  }
  emitInternalInvalid(fb, host, d, { args: { role: 'fixer', prompt: 'no message one', scope: 'bad' }, result: noMessage })
  emitInternalInvalid(fb, host, d, { args: { role: 'fixer', prompt: 'no message two', scope: 'bad' }, result: noMessage })
  assert.equal(fb.status(d), '')
  emitInternalInvalid(fb, host, d, { args: { role: 'fixer', prompt: 'no message three', scope: 'bad' }, result: noMessage })
  assert.ok(fb.status(d).startsWith(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(fb.snapshot().warningsIssued, 3)
  fb.dispose()
})

test('host INVALID_ARGS without a structured field keeps full conservative identity across prompt rewrites', () => {
  const host = createHost()
  const fb = feedbackFor(host)
  const a = agent('host-prompt-rewrite')
  const send = prompt => {
    host.emit('tools/result', execFor(a, { arguments: { role: 'fixer', prompt } }), hostArgsError())
    return fb.status(a)
  }
  assert.equal(send('host prompt one').includes(DELEGATION_FEEDBACK_REPEAT_PREFIX), false)
  assert.equal(send('host prompt one').includes(DELEGATION_FEEDBACK_REPEAT_PREFIX), false)
  const changed = send('host prompt two')
  assert.ok(changed.includes(DELEGATION_FEEDBACK_NOTICE_PREFIX))
  assert.equal(changed.includes(DELEGATION_FEEDBACK_REPEAT_PREFIX), false, 'a host prompt rewrite is a changed full identity')
  assert.equal(send('host prompt two').includes(DELEGATION_FEEDBACK_REPEAT_PREFIX), false)
  const warned = send('host prompt two')
  assert.ok(warned.includes(DELEGATION_FEEDBACK_NOTICE_PREFIX))
  assert.ok(warned.includes(DELEGATION_FEEDBACK_REPEAT_PREFIX))
  assert.equal(warned.includes(SECRET_HOST), false)
  assert.equal(warned.includes(SECRET_ARGS), false)
  assert.equal(fb.snapshot().warningsIssued, 1)
  fb.dispose()
})
