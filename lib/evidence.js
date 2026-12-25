
const WARNING_INTERVAL_MS = 60_000

function warningOf(ctx) {
  try {
    const logger = ctx.logger
    return logger !== null
      && (typeof logger === 'object' || typeof logger === 'function')
      && typeof logger.warn === 'function'
      ? logger.warn.bind(logger)
      : undefined
  } catch {
    return undefined
  }
}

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
    }
  }

  return function publish(record) {
    try {
      const result = emit(record)
      if (result !== null
        && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        void Promise.resolve(result).then(undefined, reportFailure)
      }
    } catch {
      reportFailure()
    }
  }
}
