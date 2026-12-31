const CHILD_TITLE_UNSAFE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u202a-\u202e\u2066-\u2069]/
const CHILD_TITLE_UNSAFE_URL = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s]+/i
const CHILD_TITLE_UNSAFE_PATH = /(?:[a-z]:[\\/]|\\\\[^\\\s]+\\|(?:\.{1,2}|~)[\\/]|\/[\w.-]+\/[\w.-]+|[\w.-]+[\\/]+[\w.-]+\.[a-z0-9]{1,8}(?::\d+)?(?:#l\d+(?:-l?\d+)?)?|[\w.-]+[\\/]+[\w.-]+[\\/])/i
const CHILD_TITLE_UNSAFE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{12,})\b/,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}\b/,
  /\b(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/i,
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|pwd|token)\s*[:=]\s*[^\s,;]{4,}/i,
  /(?:密码|口令|令牌|密钥)\s*[:：=]\s*\S{4,}/u,
]
const CHILD_TITLE_UNSAFE_TESTS = CHILD_TITLE_UNSAFE_PATTERNS.map(pattern => title => pattern.test(title))

export function unsafeChildTitle(text) {
  return CHILD_TITLE_UNSAFE_CONTROL.test(text)
    || CHILD_TITLE_UNSAFE_URL.test(text)
    || CHILD_TITLE_UNSAFE_PATH.test(text)
    || CHILD_TITLE_UNSAFE_TESTS.some(test => test(text))
}
