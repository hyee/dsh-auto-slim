// Pass only facts from an exact host turn/end error; a category is evidence, not dispatch permission.
export function classifyFailure(facts) {
  const { code, status } = facts ?? {}
  if (code === 'AMBIGUOUS_DELIVERY') return 'delivery-unknown'
  if (status === 401 || status === 403
    || ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'HTTP_401', 'HTTP_403'].includes(code)) return 'denied'
  if (code === 'STREAM_CLOSED' || code === 'TIMEOUT') return 'delivery-unknown'
  if (code === 'ABORTED' || code === 'CANCELLED' || code === 'CONTEXT_WINDOW_EXCEEDED') return 'unknown'
  if (code === 'TRANSPORT') return 'provider-transport'
  if (code === 'SERVER' && status === undefined) return 'transient-provider'
  if (status === 408 || status === 429) return 'transient-provider'
  if (Number.isInteger(status) && ((status >= 499 && status <= 504) || (status >= 512 && status <= 599))) {
    return 'transient-provider'
  }
  return 'unknown'
}
