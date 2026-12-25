
import { createPublisher } from './evidence.js'

function isName(value) {
  return typeof value === 'string' && value.length > 0
}

function readRoute(source) {
  if (source === null || typeof source !== 'object') return undefined
  const { provider, model, reasoningEffort } = source
  if (!isName(provider) || !isName(model)) return undefined
  return isName(reasoningEffort) ? { provider, model, reasoningEffort } : { provider, model }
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

  const offStream = ctx.on('llm/stream', function (options, next) {
    try {
      const route = readRoute(options)
      if (route !== undefined) publish(routeEvent('llm/stream', options.sessionId, route))
    } catch {
    }
    return next()
  })

  const onSession = (session, event) => {
    try {
      if (event === null || typeof event !== 'object') return
      const sessionId = session?.id
      if (event.type === 'request/header') {
        if (!isName(sessionId)) return
        const route = readRoute(event.data?.header?.config)
        if (route !== undefined) publish(routeEvent('request/header', sessionId, route))
      } else if (event.type === 'model/selection') {
        if (!isName(sessionId)) return
        const route = readRoute(event.data)
        if (route !== undefined) publish(routeEvent('model/selection', sessionId, route))
      }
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
