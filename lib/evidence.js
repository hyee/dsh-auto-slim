/**
 * Shared exception isolation for the observation lanes' emit callbacks.
 *
 * An observation consumer may fail synchronously or return a rejected promise.
 * Neither may reach the host's model stream, waterfall `next()`, session
 * append, or subagent publication, so every emit is called inside this guard.
 * When the context offers a logger, at most one generic warning per minute is
 * written per publisher. Failure details and the observed record are never
 * logged, so sensitive payload data cannot leak into logs.
 */

const WARNING_INTERVAL_MS = 60_000

function warningOf(ctx) {
  try {
    const logger = ctx.logger
    // Cordis's callable logger service is a function object, so accept both.
    return logger !== null
      && (typeof logger === 'object' || typeof logger === 'function')
      && typeof logger.warn === 'function'
      ? logger.warn.bind(logger)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Wrap one emit callback with exception isolation.
 *
 * @param {object} ctx - plugin context whose logger may receive a rate-limited warning.
 * @param {(record: object) => unknown} emit - observation sink; may throw or return a promise.
 * @param {string} [label] - static lane name used in the warning, never payload data.
 * @returns {(record: object) => void} publisher that never throws or leaves a rejection unhandled.
 */
export function createPublisher(ctx, emit, label = 'observation') {
  const warn = warningOf(ctx)
  let lastWarningAt = -Infinity
  let suppressed = 0

  function reportFailure() {
    if (warn === undefined) return
    const now = Date.now()
    if (now - lastWarningAt < WARNING_INTERVAL_MS) {
      suppressed += 1
      return
    }
    const note = suppressed === 0 ? '' : ` (${suppressed} earlier failure(s) suppressed)`
    suppressed = 0
    lastWarningAt = now
    try {
      warn(`auto-slim: ${label} emit failed${note}; failure details withheld`)
    } catch {
      // A failing logger must not become a host-visible failure either.
    }
  }

  return function publish(record) {
    try {
      const result = emit(record)
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        // Handling the rejection here is what keeps an async consumer from
        // surfacing as an unhandledRejection; the host never waits for emit.
        void Promise.resolve(result).then(undefined, reportFailure)
      }
    } catch {
      reportFailure()
    }
  }
}
