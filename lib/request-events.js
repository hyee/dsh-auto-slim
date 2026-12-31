
import { createPublisher } from './evidence.js'
import { serviceOf } from './ptc-surface.js'
import { PTC_TRANSPORT_TOOL_NAMES } from './tool-names.js'

function isName(value) {
  return typeof value === 'string' && value.length > 0
}

function readRoute(source) {
  if (source === null || typeof source !== 'object') return undefined
  const { provider, model, reasoningEffort } = source
  if (!isName(provider) || !isName(model)) return undefined
  return isName(reasoningEffort) ? { provider, model, reasoningEffort } : { provider, model }
}

function sessionRoute(event) {
  if (event === null || typeof event !== 'object') return
  if (event.type === 'request/header') return readRoute(event.data?.header?.config)
  if (event.type === 'model/selection') return readRoute(event.data)
}

function watchStreams(ctx, observe) {
  return ctx.on('llm/stream', (options, next) => {
    try {
      const route = readRoute(options)
      if (route !== undefined) observe(options, route)
    } catch {
    }
    return next()
  })
}

function routeEvent(event, sessionId, route) {
  const payload = { event }
  if (isName(sessionId)) payload.sessionId = sessionId
  payload.provider = route.provider
  payload.model = route.model
  if (route.reasoningEffort !== undefined) payload.reasoningEffort = route.reasoningEffort
  return payload
}

export function watchRequests(ctx, emit) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('watchRequests: ctx must be a Cordis context exposing on()')
  }
  if (typeof emit !== 'function') {
    throw new TypeError('watchRequests: emit must be a function')
  }

  const publish = createPublisher(ctx, emit, 'request-events')

  const offStream = watchStreams(ctx, (options, route) => {
    publish(routeEvent('llm/stream', options.sessionId, route))
  })

  const onSession = (session, event) => {
    try {
      const sessionId = session?.id
      if (!isName(sessionId)) return
      const route = sessionRoute(event)
      if (route !== undefined) publish(routeEvent(event.type, sessionId, route))
    } catch {
    }
  }
  let offSession
  try {
    offSession = ctx.on('session/event', onSession)
  } catch (error) {
    try { if (typeof offStream === 'function') offStream() } catch {  }
    throw error
  }

  let disposed = false
  return function dispose() {
    if (disposed) return
    disposed = true
    try {
      if (typeof offStream === 'function') offStream()
    } finally {
      if (typeof offSession === 'function') offSession()
    }
  }
}

export function watchChildActivity(ctx, observe) {
  const disposers = []
  function dispose() {
    for (const off of disposers.splice(0)) {
      try { off() } catch {}
    }
  }
  try {
    disposers.push(watchStreams(ctx, (options, route) => {
      if (options.purpose !== undefined || !isName(options.sessionId)) return
      const agent = serviceOf(ctx, 'agents')?.currentInitiator?.()
      if (agent?.session?.id === options.sessionId) observe(agent.session, { phase: 'model', model: route.model })
    }))
    disposers.push(ctx.on('session/event', (session, event) => {
      try {
        if (!Number.isSafeInteger(event?.seq) || event.seq < 0) return
        const route = sessionRoute(event)
        const { type, data, seq } = event
        if (route) observe(session, { phase: 'model', model: route.model }, seq)
        else if ((type === 'tool/call' || type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') && isName(data?.name)) {
          observe(session, { phase: 'tool', toolName: data.name }, seq)
        } else if (type === 'tool/result' && data?.message?.role === 'tool') observe(session, { phase: 'tool' }, seq)
        else if ((type === 'llm/retry' || type === 'llm/retry-started') && Number.isSafeInteger(data?.retry) && data.retry > 0) {
          observe(session, { phase: 'retry', retryCount: data.retry }, seq)
        }
      } catch {}
    }))
    disposers.push(ctx.on('tools/result', exec => {
      try {
        // A completed PTC envelope must not mask its last nested tool.
        if (isName(exec?.name) && exec.agent && !PTC_TRANSPORT_TOOL_NAMES.includes(exec.name)) {
          observe(exec.agent.session, { phase: 'tool', toolName: exec.name })
        }
      } catch {}
    }))
    disposers.push(ctx.on('agent/assistant-stream', payload => {
      try {
        if (payload?.frame?.type === 'chunk') observe(payload.agent.session, { phase: 'model' })
      } catch {}
    }))
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}
