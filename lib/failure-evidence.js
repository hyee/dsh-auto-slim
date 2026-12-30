// Pass only facts from an exact host turn/end error; a category is evidence, not dispatch permission.
export function classifyFailure(facts) {
  const { code, status } = facts ?? {}
  if (code === 'AMBIGUOUS_DELIVERY') return 'delivery-unknown'
  if (status === 401 || status === 403
    || ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'HTTP_401', 'HTTP_403'].includes(code)) return 'denied'
  if (code === 'TRANSPORT') return 'provider-transport'
  if (status === 502 || status === 503 || status === 504 || code === 'SERVER') return 'transient-provider'
  if (code === 'STREAM_CLOSED' || code === 'TIMEOUT') return 'delivery-unknown'
  return 'unknown'
}
