
import {
  ORCHESTRATOR_TOOL_NAME,
  PTC_TRANSPORT_TOOL_NAMES,
  SLIM_AUTO_DELEGATE_TOOL_NAME,
} from './delegation-gate.js'

export const ENTRY_EVIDENCE_LIMIT = 512

const HOST_CALL_ID = /^[\x21-\x7E]{1,512}$/
const ENTRY_NAMES = new Set([ORCHESTRATOR_TOOL_NAME, SLIM_AUTO_DELEGATE_TOOL_NAME])
const PTC_OUTER_NAMES = new Set(PTC_TRANSPORT_TOOL_NAMES)
const SURFACE_STATES = new Set(['own', 'conflict', 'missing', 'stale'])
const APPROVAL_CODES = new Set(['APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE'])
const HOST_RESULT_CODES = new Set(['UNKNOWN_TOOL', ...APPROVAL_CODES])

function hostIdentifier(value) {
  return typeof value === 'string' && HOST_CALL_ID.test(value) ? value : undefined
}

function entryNameFor(name) {
  return name === SLIM_AUTO_DELEGATE_TOOL_NAME ? SLIM_AUTO_DELEGATE_TOOL_NAME : undefined
}

function entryNameProperty(name) {
  return name === SLIM_AUTO_DELEGATE_TOOL_NAME ? { entryName: name } : {}
}

function identityOf(exec) {
  if (exec === null || (typeof exec !== 'object' && typeof exec !== 'function')) return undefined
  try {
    const sessionId = hostIdentifier(exec.agent?.session?.id)
    const callId = hostIdentifier(exec.callId)
    const rootCallId = hostIdentifier(exec.rootCallId)
    const name = typeof exec.name === 'string' ? exec.name : undefined
    const nested = exec.parent !== undefined && exec.parent !== null
    if (sessionId === undefined || callId === undefined || rootCallId === undefined
      || name === undefined) return undefined
    return { sessionId, callId, rootCallId, name, nested }
  } catch {
    return undefined
  }
}

function scopeKey(...parts) {
  return parts.join('\u0000')
}

function hostResultCodeOf(result) {
  try {
    if (result === null || typeof result !== 'object' || result.isError !== true) return undefined
    const error = result.error
    if (error === null || typeof error !== 'object') return undefined
    const info = error.info
    if (info === null || typeof info !== 'object') return undefined
    const code = info.code
    return typeof code === 'string' && HOST_RESULT_CODES.has(code) ? code : undefined
  } catch {
    return undefined
  }
}

function surfaceStateOf(proof) {
  try {
    if (proof === null || typeof proof !== 'object') return undefined
    if (proof.stale === true) return 'stale'
    const state = proof.state
    return typeof state === 'string' && SURFACE_STATES.has(state) ? state : undefined
  } catch {
    return undefined
  }
}

export function createEntryEvidence(ctx, options = {}) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')
    || typeof ctx.on !== 'function') {
    throw new TypeError('createEntryEvidence: ctx must expose on(event, listener)')
  }
  const opts = options !== null && typeof options === 'object' ? options : {}
  const recordEvent = typeof opts.recordEvent === 'function' ? opts.recordEvent : undefined
  const resolveSurface = typeof opts.resolveSurface === 'function' ? opts.resolveSurface : undefined
  const maxTracked = Number.isSafeInteger(opts.maxTracked) && opts.maxTracked > 0
    ? opts.maxTracked
    : ENTRY_EVIDENCE_LIMIT

  let disposed = false
  let listening = false
  let loss = false
  const pendingStarts = new Set()
  const calledRoots = new Set()
  const enteredCalls = new Map()
  const resultSeen = new Set()
  const settledOuter = new Set()
  const surfaceSeen = new Set()
  const disposers = []

  function remember(set, value) {
    if (set.has(value)) return
    if (set.size >= maxTracked) set.delete(set.values().next().value)
    set.add(value)
  }

  function emit(event) {
    if (recordEvent === undefined) return
    try {
      const result = recordEvent({ ...event, at: Date.now() })
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => {})
      }
    } catch {
    }
  }

  function rememberCalledRoot(sessionId, rootCallId) {
    const key = scopeKey(sessionId, rootCallId)
    if (calledRoots.has(key)) return
    if (calledRoots.size >= maxTracked) {
      loss = true
      return
    }
    calledRoots.add(key)
  }

  function observeSurface(layer, state, ids = undefined, entryName = undefined) {
    if (state === undefined) return
    const key = [
      layer, state, ids?.sessionId ?? '', ids?.callId ?? '', ids?.rootCallId ?? '',
      entryName ?? '',
    ].join('\u0000')
    if (surfaceSeen.has(key)) return
    remember(surfaceSeen, key)
    emit({
      type: 'entry.surface',
      ...entryNameProperty(entryName),
      ...(ids?.sessionId === undefined ? {} : { sessionId: ids.sessionId }),
      layer,
      state,
      ...(ids?.callId === undefined ? {} : { callId: ids.callId }),
      ...(ids?.rootCallId === undefined ? {} : { rootCallId: ids.rootCallId }),
    })
  }

  function maybeResolveSurface(exec, identity, layer) {
    if (resolveSurface === undefined) return
    let proof
    try {
      proof = resolveSurface(exec)
    } catch {
      return
    }
    observeSurface(layer, surfaceStateOf(proof), {
      sessionId: identity.sessionId,
      callId: identity.callId,
      rootCallId: identity.rootCallId,
    }, entryNameFor(identity.name))
  }

  function handleEntryResult(identity, result, exec) {
    const { sessionId, callId, rootCallId, nested, name } = identity
    const entryName = entryNameFor(name)
    const key = scopeKey(sessionId, callId)
    if (resultSeen.has(key)) return
    remember(resultSeen, key)
    const layer = nested ? 'ptc-inner' : 'native'
    if (nested) rememberCalledRoot(sessionId, rootCallId)

    const direct = enteredCalls.get(key)
    const wasEntered = direct !== undefined
      && direct.rootCallId === rootCallId && direct.layer === layer && direct.name === name
    if (direct !== undefined) enteredCalls.delete(key)

    const isError = result !== null && typeof result === 'object' ? result.isError : undefined
    let state
    let reason
    if (wasEntered) {
      state = isError === true ? 'failed' : isError === false ? 'returned' : 'unknown'
    } else if (isError === true) {
      const code = hostResultCodeOf(result)
      if (code === 'UNKNOWN_TOOL') {
        state = 'unavailable'
        reason = code
      } else if (code !== undefined) {
        state = 'blocked'
        reason = code
      } else {
        state = 'unknown'
      }
    } else {
      state = 'unknown'
    }
    emit({
      type: 'entry.result',
      ...entryNameProperty(entryName),
      sessionId,
      callId,
      rootCallId,
      layer,
      state,
      ...(reason === undefined ? {} : { reason }),
    })
    maybeResolveSurface(exec, identity, layer)
  }

  function handleOuterResult(identity) {
    const { sessionId, callId, rootCallId } = identity
    if (rootCallId !== callId) return
    const key = scopeKey(sessionId, callId)
    if (settledOuter.has(key)) return
    remember(settledOuter, key)

    const started = pendingStarts.delete(key)
    const rootKey = scopeKey(sessionId, rootCallId)
    const called = calledRoots.has(rootKey)
    calledRoots.delete(rootKey)
    let state
    let reason
    if (called) {
      state = 'called'
    } else if (started && !loss) {
      state = 'no-call'
    } else {
      state = 'unknown'
      reason = loss ? 'observation-incomplete' : 'start-not-observed'
    }
    emit({
      type: 'entry.observation',
      sessionId,
      rootCallId,
      layer: 'ptc-outer',
      state,
      ...(reason === undefined ? {} : { reason }),
    })
  }

  function onToolsResult(exec, result) {
    if (disposed) return
    try {
      const identity = identityOf(exec)
      if (identity === undefined) return
      if (ENTRY_NAMES.has(identity.name)) {
        handleEntryResult(identity, result, exec)
      } else if (!identity.nested && PTC_OUTER_NAMES.has(identity.name)) {
        handleOuterResult(identity)
      }
    } catch {
    }
  }

  function onSessionEvent(session, event) {
    if (disposed) return
    try {
      if (event === null || typeof event !== 'object' || event.type !== 'tool/call') return
      const data = event.data
      if (data === null || typeof data !== 'object') return
      if (typeof data.name !== 'string' || !PTC_OUTER_NAMES.has(data.name)) return
      const sessionId = hostIdentifier(session?.id)
      const callId = hostIdentifier(data.callId)
      if (sessionId === undefined || callId === undefined) return
      const key = scopeKey(sessionId, callId)
      if (pendingStarts.has(key)) return
      if (pendingStarts.size >= maxTracked) {
        return
      }
      pendingStarts.add(key)
    } catch {
    }
  }

  try {
    const offResult = ctx.on('tools/result', onToolsResult)
    if (typeof offResult === 'function') disposers.push(offResult)
    const offSession = ctx.on('session/event', onSessionEvent)
    if (typeof offSession === 'function') disposers.push(offSession)
    listening = true
  } catch {
    for (const disposer of disposers.splice(0)) {
      try {
        disposer()
      } catch {
      }
    }
    listening = false
  }

  function entered(exec) {
    if (disposed) return false
    try {
      const identity = identityOf(exec)
      if (identity === undefined || !ENTRY_NAMES.has(identity.name)) return false
      const key = scopeKey(identity.sessionId, identity.callId)
      if (enteredCalls.has(key)) return false
      if (enteredCalls.size >= maxTracked) return false
      const layer = identity.nested ? 'ptc-inner' : 'native'
      enteredCalls.set(key, { rootCallId: identity.rootCallId, layer, name: identity.name })
      if (identity.nested) rememberCalledRoot(identity.sessionId, identity.rootCallId)
      emit({
        type: 'entry.observed',
        ...entryNameProperty(entryNameFor(identity.name)),
        sessionId: identity.sessionId,
        callId: identity.callId,
        rootCallId: identity.rootCallId,
        layer,
        state: 'entered',
      })
      return true
    } catch {
      return false
    }
  }

  function noteSurface(proof) {
    if (disposed) return false
    try {
      if (proof === null || typeof proof !== 'object') return false
      const proofEntryName = proof.entryName
      if (proofEntryName !== undefined && proofEntryName !== SLIM_AUTO_DELEGATE_TOOL_NAME) return false
      const route = proof.route !== undefined ? proof.route : proof.layer
      const layer = route === 'native' ? 'native'
        : route === 'ptc' || route === 'ptc-inner' ? 'ptc-inner'
          : undefined
      if (layer === undefined) return false
      const state = surfaceStateOf(proof)
      if (state === undefined) return false
      const sessionId = hostIdentifier(proof.sessionId)
      const callId = hostIdentifier(proof.callId)
      const rootCallId = hostIdentifier(proof.rootCallId)
      observeSurface(layer, state, {
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(callId === undefined ? {} : { callId }),
        ...(rootCallId === undefined ? {} : { rootCallId }),
      }, proofEntryName)
      return true
    } catch {
      return false
    }
  }

  function snapshot() {
    return {
      active: !disposed,
      listening,
      pendingStarts: pendingStarts.size,
      calledRoots: calledRoots.size,
      entered: enteredCalls.size,
      resultSeen: resultSeen.size,
      settledOuter: settledOuter.size,
      overflowed: loss,
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    listening = false
    for (const disposer of disposers.splice(0)) {
      try {
        disposer()
      } catch {
      }
    }
    pendingStarts.clear()
    calledRoots.clear()
    enteredCalls.clear()
    resultSeen.clear()
    settledOuter.clear()
    surfaceSeen.clear()
  }

  return { entered, noteSurface, snapshot, dispose }
}
