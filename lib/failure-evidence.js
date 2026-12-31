// Pass only facts from an exact host turn/end error; a category is evidence, not dispatch permission.
export function classifyFailure(facts) {
  const { code, status } = facts ?? {}
  if (code === 'AMBIGUOUS_DELIVERY') return 'delivery-unknown'
  if (status === 401 || status === 403
    || ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'HTTP_401', 'HTTP_403',
      'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID'].includes(code)) return 'denied'
  if (code === 'STREAM_CLOSED' || code === 'TIMEOUT') return 'delivery-unknown'
  if (['ABORTED', 'CANCELLED', 'INTERRUPTED', 'CONTEXT_WINDOW_EXCEEDED', 'QUOTA', 'ACCOUNT_QUOTA',
    'INVALID_REQUEST', 'CONTENT_REFUSED', 'INVALID_REPLAY_STATE', 'IMAGE_OFFLOAD_REQUIRED',
    'CLIENT_UPGRADE_REQUIRED'].includes(code)) return 'unknown'
  if (status === undefined) {
    if (code === 'TRANSPORT') return 'provider-transport'
    if (code === 'SERVER' || code === 'RATE_LIMIT') return 'transient-provider'
  }
  if (Number.isInteger(status) && (status === 408 || status === 429
    || (status >= 499 && status <= 504) || (status >= 512 && status <= 599))) {
    return code === 'TRANSPORT' ? 'provider-transport' : 'transient-provider'
  }
  return 'unknown'
}

function jitter(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1))
}

export function recoveryDelayMs(facts) {
  const category = classifyFailure(facts)
  if (category !== 'transient-provider' && category !== 'provider-transport') return undefined
  const { code, status, providerRetryAfterMs } = facts
  if (Number.isFinite(providerRetryAfterMs) && providerRetryAfterMs > 0) {
    return providerRetryAfterMs <= 120_000 ? Math.ceil(providerRetryAfterMs) : undefined
  }
  if (status === 429 || code === 'RATE_LIMIT') return jitter(15_000, 18_000)
  if (status === 408 || code === 'TRANSPORT') return jitter(3_000, 5_000)
  if (status === 499) return jitter(5_000, 6_000)
  if (status >= 512) return jitter(10_000, 15_000)
  return jitter(5_000, 10_000)
}
