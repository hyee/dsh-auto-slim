/**
 * Observe model-route facts without touching a model call or a session log.
 *
 * DSH 0.3.0-rc.4 exposes two different signals:
 *   - `llm/stream` is a Cordis waterfall around every streaming model call.
 *     Its listener receives `(options, next)` and must return `next()` exactly
 *     once; it must not consume or replace the returned stream.
 *   - `request/header` and `model/selection` are session-log events, not
 *     direct events. They are observed through `session/event`
 *     `(session, event)`: the header route is `event.data.header.config`, the
 *     selected route is `event.data` (a `ModelSelection`).
 *
 * The emitted object carries only `event`, `sessionId`, `provider`, `model`,
 * and, when supplied, `reasoningEffort`. Messages, tools, system prompts,
 * stop sequences, and every other field stay unread and uncopied. The module
 * performs no I/O.
 *
 * Emit failures (synchronous throws or rejected promises) are contained so
 * neither the model stream nor `next()` nor a session append is affected.
 */

import { createPublisher } from './evidence.js'

function isName(value) {
  return typeof value === 'string' && value.length > 0
}

/** Read only the route fields shared by the three sources. */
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

/**
 * Watch one Cordis context for model route selections and actual calls.
 *
 * @param {object} ctx - the plugin's Cordis context (`ctx.on` required).
 * @param {(event: object) => unknown} emit - receives
 *   `{ event, sessionId, provider, model, reasoningEffort? }`; exceptions and
 *   rejected promises are contained.
 * @returns {() => void} idempotent disposer; Cordis also disposes on unload.
 */
export function watchRequests(ctx, emit) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('watchRequests: ctx must be a Cordis context exposing on()')
  }
  if (typeof emit !== 'function') {
    throw new TypeError('watchRequests: emit must be a function')
  }

  /** Observation failures must never affect the host call or append. */
  const publish = createPublisher(ctx, emit, 'request-events')

  const offStream = ctx.on('llm/stream', function (options, next) {
    try {
      const route = readRoute(options)
      if (route !== undefined) publish(routeEvent('llm/stream', options.sessionId, route))
    } catch {
      // A throwing options object still reaches the adapter through next().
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
      // Malformed log payloads are ignored; the session keeps appending.
    }
  }
  let offSession
  try {
    offSession = ctx.on('session/event', onSession)
  } catch (error) {
    try { if (typeof offStream === 'function') offStream() } catch { /* Preserve registration error. */ }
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
