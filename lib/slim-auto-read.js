// Bounded Native read/search composite for direct local Native calls and auto-slim's
// synthetic Native root for non-write PTC children. Genuine PTC binding nesting is
// unavailable on this host. Every downstream call goes through the host
// ToolsService.execute pipeline (same Agent, ToolStep and signal).

import { randomUUID } from 'node:crypto'
import { posix, win32 } from 'node:path'

import { makeCwd } from './path-identity.js'
import { derivesFromOwnedDefinition } from './ptc-surface.js'

const TOOL_NAME = 'slim_auto_read'
const PTC_READ_GUIDANCE = 'Inside run_code, do not call this wrapper: it is unavailable. '
  + 'Check all required tools.read/tools.grep bindings before starting. Call them sequentially for authorized, predetermined paths and ranges; stop on denial. '
  + 'Report only completed call counts; never expose raw values or use hidden matches for follow-up reads.'
const DEFAULT_OPTIONS = Object.freeze({
  maxRequests: 4,
  maxReadLines: 80,
  maxOutputBytes: 8192,
  alignReadLimit: true,
  spill: false,
})
const MAX_REQUESTS = 8
const MIN_OUTPUT_BYTES = 1024
const MAX_OUTPUT_BYTES = 65536
const DEFAULT_READ_LIMIT = 40
const MAX_READ_LIMIT = 500
const MAX_CONTEXT_LINES = 8
const MAX_WINDOWS = 4
const MAX_WINDOW_LINES = 40
const MAX_PATH_BYTES = 1024
const MAX_PATTERN_BYTES = 4096
const MAX_INCLUDE_BYTES = 1024
const MAX_TITLE_PATH_BYTES = 160
const MAX_TITLE_PATTERN_BYTES = 120
const MAX_TITLE_INCLUDE_BYTES = 96
const MAX_ERROR_BYTES = 448
const MAX_WARNING_BYTES = 380
const MAX_SPILL_HINT_BYTES = 512
const MAX_BODY_PREVIEW_PATH_BYTES = 80
const MIN_BODY_BUDGET = 360
const PARTIAL_GREP_NOTE = '(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)'
const NO_SPILL = '(The complete result could not be saved; narrow pattern, path, or include to see more.)'
const COMPLETE_HEADER = 'slim_auto_read results'
const UNVERIFIED_NOTE = 'the visible output could not be verified against host results; only visible text is shown. Narrow native read/grep to known locations; do not infer no matches.'
const UNVERIFIED_CONTEXT_NOTE = 'native grep was truncated, partial, or not verifiably unchanged by host policy, so no extra read was attempted for its context; no verified host locator is available.'
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u

function bytes(value) {
  return Buffer.byteLength(value, 'utf8')
}

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function clipText(value, maxBytes, suffix = '...') {
  if (bytes(value) <= maxBytes) return value
  const suffixBytes = bytes(suffix)
  if (maxBytes <= suffixBytes) return clipText(suffix, maxBytes, '')
  let out = ''
  let used = 0
  for (const char of value) {
    const size = bytes(char)
    if (used + size > maxBytes - suffixBytes) break
    out += char
    used += size
  }
  return out + suffix
}

function quotePreview(value, maxBytes) {
  return JSON.stringify(clipText(value, maxBytes))
}

function clampOptionInteger(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function normalizeOptions(raw) {
  const input = isRecord(raw) ? raw : {}
  return {
    maxRequests: clampOptionInteger(input.maxRequests, DEFAULT_OPTIONS.maxRequests, 1, MAX_REQUESTS),
    maxReadLines: clampOptionInteger(input.maxReadLines, DEFAULT_OPTIONS.maxReadLines, 1, MAX_READ_LIMIT),
    maxOutputBytes: clampOptionInteger(input.maxOutputBytes, DEFAULT_OPTIONS.maxOutputBytes, MIN_OUTPUT_BYTES, MAX_OUTPUT_BYTES),
    alignReadLimit: typeof input.alignReadLimit === 'boolean' ? input.alignReadLimit : DEFAULT_OPTIONS.alignReadLimit,
    spill: typeof input.spill === 'boolean' ? input.spill : DEFAULT_OPTIONS.spill,
  }
}

function resolveOptions(getOptions, agent) {
  try {
    return normalizeOptions(typeof getOptions === 'function' ? getOptions(agent) : undefined)
  } catch {
    return normalizeOptions(undefined)
  }
}

function budgetLabel(maxBytes) {
  return maxBytes % 1024 === 0 ? `${maxBytes / 1024} KiB` : `${maxBytes}-byte`
}

function resultHeader(nativeReasons, contextGaps, maxOutputBytes) {
  const reasons = [...nativeReasons]
  if (contextGaps) reasons.push('context gaps')
  if (maxOutputBytes) reasons.push('batch truncated')
  if (!reasons.length) return COMPLETE_HEADER
  const cap = maxOutputBytes ? ` (${budgetLabel(maxOutputBytes)} UTF-8 cap)` : ''
  return `slim_auto_read partial results${cap}: ${reasons.join('; ')}`
}

function parseHostReadLimit(definition) {
  try {
    if (definition === null || (typeof definition !== 'object' && typeof definition !== 'function')) return undefined
    const description = definition.parameters?.properties?.limit?.description
    if (typeof description !== 'string') return undefined
    const match = /\bDefaults to ([1-9]\d*)\b/.exec(description)
    if (match === null) return undefined
    const limit = Number(match[1])
    return Number.isSafeInteger(limit) && limit >= 1 ? limit : undefined
  } catch {
    return undefined
  }
}

function discoverHostReadLimit(tools, agent) {
  if (typeof tools.get === 'function') {
    try {
      const limit = parseHostReadLimit(tools.get('read', agent))
      if (limit !== undefined) return limit
    } catch {
    }
  }
  if (typeof tools.getAll === 'function') {
    try {
      const all = tools.getAll(agent)
      if (Array.isArray(all)) {
        for (const definition of all) {
          if (definition !== null && typeof definition === 'object' && definition.name === 'read') {
            const limit = parseHostReadLimit(definition)
            if (limit !== undefined) return limit
          }
        }
      }
    } catch {
    }
  }
  return undefined
}

function alignReadRequests(requests, hostReadLimit) {
  if (hostReadLimit === undefined) return requests
  return requests.map(request => {
    if (request.mode !== 'read' || request.limit <= hostReadLimit) return request
    return { ...request, limit: hostReadLimit }
  })
}

function spillNoticeText({ locator, retrievalHint }, budget = MAX_SPILL_HINT_BYTES) {
  const head = `[slim_auto_read full result saved at ${locator}`
  const room = Math.min(budget, MAX_SPILL_HINT_BYTES) - bytes(head) - 2
  if (room < 4) return `${head}]`
  // Do not clip a second copy of the address embedded in the host hint.
  const hint = bytes(retrievalHint) <= room ? retrievalHint : clipText(retrievalHint.replaceAll(locator, '[locator above]'), room)
  return `${head}\n${hint}]`
}

function attachSpillNotice(output, ref, maxOutputBytes, compactOutput, fallback) {
  const notice = spillNoticeText(ref)
  const room = maxOutputBytes - 2 - bytes(notice)
  if (bytes(output) <= room) return `${output}\n\n${notice}`
  if (fallback) {
    const available = maxOutputBytes - bytes(fallback) - 2
    const short = spillNoticeText(ref, available)
    if (bytes(short) <= available) return `${fallback}\n\n${short}`
  }
  if (room < MIN_BODY_BUDGET) return output
  const prefix = compactOutput(room)
  return bytes(prefix) <= room ? `${prefix}\n\n${notice}` : output
}

async function saveSpill(exec, getSpillStore, fullText) {
  try {
    const store = typeof getSpillStore === 'function' ? getSpillStore() : undefined
    if (store === null || typeof store !== 'object' || typeof store.saveText !== 'function') return null
    const sessionId = exec.agent?.session?.header?.id
    const callId = exec.callId
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    if (typeof callId !== 'string' || callId.length === 0) return null
    const ref = await store.saveText({
      owner: { sessionId },
      source: { kind: 'tool', toolName: TOOL_NAME, callId, label: 'result' },
      suggestedName: 'slim_auto_read.txt',
      content: fullText,
    })
    if (ref === null || typeof ref !== 'object') return null
    const { locator, retrievalHint } = ref
    if (typeof locator !== 'string' || !locator.trim() || CONTROL_CHARS.test(locator)) return null
    if (typeof retrievalHint !== 'string') return null
    const hint = retrievalHint.split(CONTROL_CHARS).join(' ').trim()
    return hint ? { locator, retrievalHint: hint } : null
  } catch {
    return null
  }
}

function argsError(detail) {
  const error = new Error(`invalid arguments: ${detail}`)
  error.name = 'ToolArgsError'
  error.code = 'INVALID_ARGS'
  return error
}

function contextError(detail) {
  const error = new Error(detail)
  error.name = 'ToolContextUnavailableError'
  error.code = 'TOOL_CONTEXT_UNAVAILABLE'
  return error
}

function abortError(cause) {
  const error = new Error('slim_auto_read was cancelled')
  error.name = 'AbortError'
  error.code = 'ABORTED'
  if (cause !== undefined) error.cause = cause
  return error
}

function checkText(value, label, maxBytes, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw argsError(`${label} must be a string`)
  if (!allowEmpty && value.trim().length === 0) throw argsError(`${label} must not be blank`)
  if (CONTROL_CHARS.test(value)) throw argsError(`${label} must not contain control characters or line separators`)
  if (bytes(value) > maxBytes) throw argsError(`${label} is too long (maximum ${maxBytes} UTF-8 bytes)`)
  return value
}

function checkInteger(value, label, min, max) {
  if (!Number.isSafeInteger(value)) throw argsError(`${label} must be a safe integer`)
  if (value < min || value > max) throw argsError(`${label} must be between ${min} and ${max}`)
  return value
}

function validateInclude(include) {
  if (include === '') return include
  if (include.trim().length === 0) throw argsError('search include must not be blank when given')
  if (include.startsWith('!')) throw argsError('search include must be a positive glob, not a negated pattern')
  let depth = 0
  for (const char of include) {
    if (char === '{') depth += 1
    else if (char === '}') depth = Math.max(0, depth - 1)
    else if (char === ',' && depth === 0) throw argsError('search include must be one glob, not a comma-separated list')
  }
  return include
}

function validateRequests(input, options) {
  if (!isRecord(input)) throw argsError('arguments must be an object with requests')
  const rootKeys = Object.keys(input)
  if (rootKeys.some(key => key !== 'requests')) throw argsError('only the requests key is allowed')
  if (!Array.isArray(input.requests)) throw argsError('requests must be an array')
  if (input.requests.length < 1 || input.requests.length > options.maxRequests) {
    throw argsError(`requests must contain 1 to ${options.maxRequests} items`)
  }
  const defaultReadLimit = Math.min(DEFAULT_READ_LIMIT, options.maxReadLines)
  return input.requests.map((raw, index) => {
    const where = `requests[${index}]`
    if (!isRecord(raw)) throw argsError(`${where} must be an object`)
    if (raw.mode !== 'read' && raw.mode !== 'search') throw argsError(`${where}.mode must be "read" or "search"`)
    const keys = Object.keys(raw)
    if (raw.mode === 'read') {
      const allowed = new Set(['mode', 'path', 'offset', 'limit'])
      const extra = keys.find(key => !allowed.has(key))
      if (extra !== undefined) throw argsError(`${where}.${extra} is not valid for a read request`)
      if (!Object.hasOwn(raw, 'path')) throw argsError(`${where}.path is required`)
      const path = checkText(raw.path, `${where}.path`, MAX_PATH_BYTES)
      const offset = raw.offset === undefined ? 1 : checkInteger(raw.offset, `${where}.offset`, 1, Number.MAX_SAFE_INTEGER)
      const limit = raw.limit === undefined
        ? defaultReadLimit
        : checkInteger(raw.limit, `${where}.limit`, 1, options.maxReadLines)
      if (offset > Number.MAX_SAFE_INTEGER - (limit - 1)) {
        throw argsError(`${where}.offset + limit - 1 must be a safe integer`)
      }
      return { mode: 'read', path, offset, limit }
    }
    const allowed = new Set(['mode', 'pattern', 'path', 'include', 'context_lines'])
    const extra = keys.find(key => !allowed.has(key))
    if (extra !== undefined) throw argsError(`${where}.${extra} is not valid for a search request`)
    if (!Object.hasOwn(raw, 'pattern')) throw argsError(`${where}.pattern is required`)
    const pattern = checkText(raw.pattern, `${where}.pattern`, MAX_PATTERN_BYTES, { allowEmpty: true })
    if (pattern.length === 0) throw argsError(`${where}.pattern must not be empty`)
    const path = raw.path === undefined ? undefined : checkText(raw.path, `${where}.path`, MAX_PATH_BYTES)
    const include = raw.include === undefined
      ? undefined
      : validateInclude(checkText(raw.include, `${where}.include`, MAX_INCLUDE_BYTES, { allowEmpty: true }))
    const contextLines = raw.context_lines === undefined
      ? 0
      : checkInteger(raw.context_lines, `${where}.context_lines`, 0, MAX_CONTEXT_LINES)
    return {
      mode: 'search',
      pattern,
      ...path === undefined ? {} : { path },
      ...include === undefined ? {} : { include },
      context_lines: contextLines,
    }
  })
}

function nativeArguments(request) {
  if (request.mode === 'read') {
    return { file_path: request.path, offset: request.offset, limit: request.limit }
  }
  return {
    pattern: request.pattern,
    ...request.path === undefined ? {} : { path: request.path },
    ...request.include === undefined ? {} : { include: request.include },
  }
}

function headerLine(request, index, count) {
  const prefix = `[${index + 1}/${count}]`
  if (request.mode === 'read') {
    return `${prefix} read ${quotePreview(request.path, MAX_TITLE_PATH_BYTES)} offset=${request.offset} limit=${request.limit}`
  }
  const parts = [`${prefix} search pattern=${quotePreview(request.pattern, MAX_TITLE_PATTERN_BYTES)}`]
  if (request.path !== undefined) parts.push(`path=${quotePreview(request.path, MAX_TITLE_PATH_BYTES)}`)
  if (request.include !== undefined) parts.push(`include=${quotePreview(request.include, MAX_TITLE_INCLUDE_BYTES)}`)
  parts.push(`context_lines=${request.context_lines}`)
  return parts.join(' ')
}

function visibleText(result) {
  if (!isRecord(result) || !Array.isArray(result.content)) return ''
  const parts = []
  for (const block of result.content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block !== null && typeof block === 'object') {
      const type = typeof block.type === 'string' ? block.type.replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 32) : 'unknown'
      parts.push(`[${type} content omitted]`)
    } else {
      parts.push('[non-text content omitted]')
    }
  }
  return parts.join('\n')
}

function safeField(value, fallback, maxBytes = 28) {
  if (typeof value !== 'string' || value.length === 0) return `${fallback}?`
  return clipText(value.replace(/[^A-Za-z0-9_.:-]/g, '?'), maxBytes)
}

function isSingleTextResult(result) {
  return isRecord(result) && result.isError === false && Array.isArray(result.content)
    && result.content.length === 1 && isRecord(result.content[0])
    && result.content[0].type === 'text' && typeof result.content[0].text === 'string'
}

function errorSummary(label, toolName, result) {
  const missing = !isRecord(result) || result.isError !== true
  let name = 'SlimAutoReadHostResult'
  let code = 'MISSING_RESULT'
  let diagnostic = `host tools.execute returned no failed result for ${toolName}`
  if (!missing) {
    const info = result.error !== null && typeof result.error === 'object' ? result.error.info : undefined
    const record = info !== null && typeof info === 'object' ? info : {}
    name = safeField(record.name, 'unknown')
    code = safeField(record.code, 'unknown')
    diagnostic = visibleText(result) || '(no visible diagnostic)'
  }
  const prefix = `ERROR ${label}: tool=${toolName} name=${JSON.stringify(name)} code=${JSON.stringify(code)} diagnostic=`
  const autoReview = code.includes('AUTO_REVIEW') || name.includes('AutoReview')
  const hintTail = autoReview
    ? ' Hint: if the host allows, call native read/grep directly through its already-authorized entries; this tool does not bypass host policy.'
    : ''
  const truncation = ' ... [diagnostic truncated]'
  let remaining = MAX_ERROR_BYTES - bytes(prefix) - bytes(hintTail)
  if (remaining < 0) return clipText(prefix, MAX_ERROR_BYTES, '')
  if (bytes(diagnostic) > remaining) {
    const room = remaining - bytes(truncation)
    if (room >= 24) return prefix + clipText(diagnostic, room, truncation) + hintTail
    return clipText(`${prefix}${diagnostic}${hintTail}`, MAX_ERROR_BYTES, '')
  }
  return prefix + diagnostic + hintTail
}

function errorCode(result) {
  if (!isRecord(result) || result.isError !== true) return undefined
  const info = result.error !== null && typeof result.error === 'object' ? result.error.info : undefined
  return info !== null && typeof info === 'object' && typeof info.code === 'string' ? info.code : undefined
}

function isCancellationResult(result) {
  const code = errorCode(result)
  return code === 'ABORTED' || code === 'ABORTED_BEFORE_DISPATCH'
}

function warningLine(text) {
  return clipText(`WARNING: ${text}`, MAX_WARNING_BYTES, ' ... [warning truncated]')
}

function strictCanonical(value) {
  if (!isRecord(value)) return null
  const keys = Object.keys(value)
  if (keys.some(key => key !== 'matches' && key !== 'incomplete')) return null
  if (!Array.isArray(value.matches)) return null
  if (Object.hasOwn(value, 'incomplete') && typeof value.incomplete !== 'string') return null
  const matches = []
  for (const raw of value.matches) {
    if (!isRecord(raw)) return null
    const matchKeys = Object.keys(raw)
    if (matchKeys.length !== 3 || !matchKeys.includes('path') || !matchKeys.includes('lineNumber') || !matchKeys.includes('line')) {
      return null
    }
    if (typeof raw.path !== 'string' || raw.path.length === 0 || CONTROL_CHARS.test(raw.path)) return null
    if (!Number.isSafeInteger(raw.lineNumber) || raw.lineNumber < 1) return null
    if (typeof raw.line !== 'string' || raw.line.includes('\n')) return null
    matches.push({ path: raw.path, lineNumber: raw.lineNumber, line: raw.line })
  }
  return {
    matches,
    incomplete: Object.hasOwn(value, 'incomplete') ? value.incomplete : undefined,
  }
}

function buildGroups(matches) {
  const byPath = new Map()
  for (const match of matches) {
    let group = byPath.get(match.path)
    if (group === undefined) {
      group = { path: match.path, rows: [] }
      byPath.set(match.path, group)
    }
    group.rows.push({
      lineNumber: match.lineNumber,
      text: match.line,
      rawRow: `Line ${match.lineNumber}: ${match.line}`,
    })
  }
  return [...byPath.values()]
}

function makeLayout(header, groups, rawText) {
  const flatRows = []
  for (const group of groups) {
    for (const row of group.rows) flatRows.push({ path: group.path, lineNumber: row.lineNumber })
  }
  return { header, groups, flatRows, totalRows: flatRows.length, rawText }
}

function proveCompleteGrep(value, text) {
  const canonical = strictCanonical(value)
  if (canonical === null || canonical.incomplete !== undefined || typeof text !== 'string') return null
  const count = canonical.matches.length
  if (count === 0) {
    return text === 'No matches found' ? { layout: makeLayout('', [], text) } : null
  }
  const header = `Found ${count} ${count === 1 ? 'match' : 'matches'}`
  const prefix = `${header}\n\n`
  if (!text.startsWith(prefix)) return null
  const groups = parseGrepGroups(text.slice(prefix.length))
  if (groups === null) return null
  const expectedGroups = buildGroups(canonical.matches)
  if (groups.length !== expectedGroups.length) return null
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const group = groups[groupIndex]
    const expected = expectedGroups[groupIndex]
    if (group.path !== expected.path || group.rows.length !== expected.rows.length) return null
    for (let rowIndex = 0; rowIndex < group.rows.length; rowIndex += 1) {
      const row = group.rows[rowIndex]
      const expectedRow = expected.rows[rowIndex]
      if (row.lineNumber !== expectedRow.lineNumber || !isNativePreview(row.text, expectedRow.text)) return null
      row.preview = row.text !== expectedRow.text
    }
  }
  return { layout: makeLayout(header, groups, text) }
}

const PREVIEW_SUFFIX = ' (line truncated)'

function isNativePreview(display, full) {
  if (display === full) return true
  if (!display.endsWith(PREVIEW_SUFFIX)) return false
  const prefix = display.slice(0, -PREVIEW_SUFFIX.length)
  if (prefix.length === 0 || prefix.length >= full.length || !full.startsWith(prefix)) return false
  const last = prefix.charCodeAt(prefix.length - 1)
  return last < 0xD800 || last > 0xDBFF
}

function parseGrepGroups(body) {
  if (body === '') return []
  const rawGroups = body.split('\n\n')
  const groups = []
  for (const rawGroup of rawGroups) {
    const lines = rawGroup.split('\n')
    if (lines.length < 2 || lines[0].length === 0) return null
    const path = lines[0]
    const rows = []
    for (let index = 1; index < lines.length; index += 1) {
      const match = /^Line ([1-9]\d*): ([\s\S]*)$/.exec(lines[index])
      if (match === null) return null
      const lineNumber = Number(match[1])
      if (!Number.isSafeInteger(lineNumber)) return null
      rows.push({ lineNumber, text: match[2], rawRow: lines[index] })
    }
    groups.push({ path, rows })
  }
  return groups
}

function proveHostSpill(value, text) {
  const canonical = strictCanonical(value)
  if (canonical === null || typeof text !== 'string') return null
  let core = text
  let partial = false
  if (canonical.incomplete !== undefined) {
    partial = true
    const suffix = canonical.incomplete.length > 0
      ? `\n\n${canonical.incomplete}\n\n${PARTIAL_GREP_NOTE}`
      : `\n\n${PARTIAL_GREP_NOTE}`
    if (!core.endsWith(suffix)) return null
    core = core.slice(0, -suffix.length)
  }
  let recoveryLine
  if (core.endsWith(NO_SPILL)) recoveryLine = NO_SPILL
  else {
    const match = /\(Full grep result stored at: [^\n]+\)$/.exec(core)
    if (match === null) return null
    recoveryLine = match[0]
  }
  if (!core.endsWith(`\n\n${recoveryLine}`)) return null
  core = core.slice(0, -(recoveryLine.length + 2))
  const headerMatch = /^Found ([0-9]+) of ([0-9]+) matches\n\n/.exec(core)
  if (headerMatch === null) return null
  const kept = Number(headerMatch[1])
  const total = Number(headerMatch[2])
  if (!Number.isSafeInteger(kept) || !Number.isSafeInteger(total)) return null
  if (total !== canonical.matches.length || kept >= total) return null
  const body = core.slice(headerMatch[0].length)
  let groups = []
  if (kept === 0) {
    if (body !== '') return null
  } else {
    groups = parseGrepGroups(body)
    if (groups === null) return null
    let position = 0
    for (const group of groups) {
      for (const row of group.rows) {
        const match = canonical.matches[position]
        if (match === undefined || group.path !== match.path || row.lineNumber !== match.lineNumber) return null
        if (!isNativePreview(row.text, match.line)) return null
        position += 1
      }
    }
    if (position !== kept) return null
  }
  const header = `Found ${kept} of ${total} matches`
  return {
    hintLine: recoveryLine,
    hasLocator: recoveryLine.startsWith('(Full grep result stored at: '),
    partial,
    layout: makeLayout(header, groups, text),
  }
}

function parseNativeRead(text, contextPath) {
  const envelope = /^<path>([^\n]*)<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>$/.exec(text)
  if (envelope === null) return null
  const path = envelope[1]
  if (contextPath !== undefined && contextPath !== path && !makeCwd(contextPath)) {
    // For context only, require the entire relative suffix at a segment boundary, without guessing a cwd.
    const actual = makeCwd(path)
    const windows = actual?.style === 'win32'
    const relative = windows ? win32.normalize(contextPath).toLowerCase() : posix.normalize(contextPath)
    if (path !== path.trim() || !actual?.key.endsWith((windows ? '\\' : '/') + relative)) return null
  }
  const body = envelope[2]
  const lines = body.split('\n')
  let footer
  let rows = []
  if (lines.length === 1) {
    footer = lines[0]
  } else {
    if (lines.length < 3 || lines[lines.length - 2] !== '') return null
    footer = lines[lines.length - 1]
    rows = []
    let previous
    for (const rawLine of lines.slice(0, -2)) {
      const match = /^([1-9]\d*): ([\s\S]*)$/.exec(rawLine)
      if (match === null) return null
      const number = Number(match[1])
      if (!Number.isSafeInteger(number) || (previous !== undefined && number !== previous + 1)) return null
      previous = number
      rows.push({ number, text: match[2], rawLine })
    }
  }
  let footerKind
  if (/^\(End of file - total ([0-9]+) lines\)$/.test(footer)) {
    const total = Number(footer.match(/^\(End of file - total ([0-9]+) lines\)$/)[1])
    if (!Number.isSafeInteger(total)) return null
    if (rows.length === 0) {
      if (total !== 0) return null
    } else if (total !== rows[rows.length - 1].number) return null
    footerKind = 'eof'
  } else {
    const shown = /^\(Showing lines ([1-9]\d*)-([1-9]\d*) of ([1-9]\d*)\. Use offset=([1-9]\d*) to continue\.\)$/.exec(footer)
    const capped = /^\(Output capped\. Showing lines ([1-9]\d*)-([1-9]\d*)\. Use offset=([1-9]\d*) to continue\.\)$/.exec(footer)
    if (rows.length === 0 || (shown === null && capped === null)) return null
    const first = Number(shown !== null ? shown[1] : capped[1])
    const last = Number(shown !== null ? shown[2] : capped[2])
    const next = Number(shown !== null ? shown[4] : capped[3])
    if (![first, last, next].every(Number.isSafeInteger)) return null
    if (rows[0].number !== first || rows[rows.length - 1].number !== last) return null
    if (shown !== null) {
      const total = Number(shown[3])
      if (!Number.isSafeInteger(total) || total <= last) return null
      footerKind = 'show'
    } else {
      footerKind = 'capped'
    }
    if (!Number.isSafeInteger(last + 1) || next !== last + 1) return null
  }
  return { path, rows, footer, footerKind }
}

function proveNativeRead(request, result, text) {
  if (request.mode !== 'read' || !isSingleTextResult(result)) return null
  const value = result.value
  if (!isRecord(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== 4 || !keys.includes('path') || !keys.includes('offset')
    || !keys.includes('lines') || !keys.includes('totalLines')) return null
  if (typeof value.path !== 'string' || value.path.length === 0 || CONTROL_CHARS.test(value.path)) return null
  if (request.path !== value.path) {
    // Only compare explicit roots; the host resolves relative requests, not this process.
    const expected = makeCwd(request.path)
    const actual = makeCwd(value.path)
    if (!actual || (expected && actual.key !== expected.key)) return null
    if (expected && (request.path !== request.path.trim() || value.path !== value.path.trim())) return null
  }
  if (!Number.isSafeInteger(value.offset) || value.offset !== request.offset) return null
  if (!Number.isSafeInteger(value.totalLines) || value.totalLines < 0 || !Array.isArray(value.lines)) return null
  if (value.lines.length > request.limit) return null
  const lines = []
  for (let index = 0; index < value.lines.length; index += 1) {
    const raw = value.lines[index]
    if (!isRecord(raw) || Object.keys(raw).length !== 2 || !Object.hasOwn(raw, 'number') || !Object.hasOwn(raw, 'text')) return null
    if (raw.number !== value.offset + index || !Number.isSafeInteger(raw.number) || raw.number > value.totalLines) return null
    if (typeof raw.text !== 'string' || raw.text.includes('\n')) return null
    lines.push({ number: raw.number, text: raw.text })
  }
  const endLine = lines.length > 0 ? lines[lines.length - 1].number : Math.max(0, value.offset - 1)
  const truncatedByBytes = lines.length < request.limit && endLine < value.totalLines
  if (lines.length === 0 && !truncatedByBytes && (value.offset !== 1 || value.totalLines !== 0)) return null
  let footer
  if (truncatedByBytes) footer = `(Output capped. Showing lines ${value.offset}-${endLine}. Use offset=${endLine + 1} to continue.)`
  else if (endLine < value.totalLines) footer = `(Showing lines ${value.offset}-${endLine} of ${value.totalLines}. Use offset=${endLine + 1} to continue.)`
  else footer = `(End of file - total ${value.totalLines} lines)`
  const body = lines.length > 0
    ? `${lines.map(line => `${line.number}: ${line.text}`).join('\n')}\n\n${footer}`
    : footer
  const expected = `<path>${value.path}</path>\n<type>file</type>\n<content>\n${body}\n</content>`
  if (text !== expected) return null
  return truncatedByBytes ? 'capped' : 'complete'
}

function readPartialNote(rows, shown) {
  if (shown === 0) {
    return `[partial results: no complete line fits in the remaining output budget; first omitted line is ${rows[0].number}. Re-run native read with offset=${rows[0].number} and a smaller limit (or native grep with a narrower pattern); the file may have changed.]`
  }
  const first = rows[0].number
  const last = rows[shown - 1].number
  const continuation = Number.isSafeInteger(last + 1)
    ? `native read offset=${last + 1}`
    : 'native read at an exact safe line range (no further safe offset is available)'
  return `[partial results: showing native read lines ${first}-${last} (${shown} of ${rows.length} lines in this native window). Continue with ${continuation} or a narrower native read range; the file may have changed.]`
}

function renderOpaquePrefix(text, budget, note) {
  if (budget <= 0) return { text: '', partial: true }
  if (bytes(note) > budget) return { text: clipText(note, budget, ''), partial: true }
  const lines = text.split('\n')
  let joined = ''
  let best = note
  for (let count = 1; count <= lines.length; count += 1) {
    joined += `${count === 1 ? '' : '\n'}${lines[count - 1]}`
    const candidate = `${joined}\n\n${note}`
    if (bytes(candidate) <= budget) best = candidate
    else if (bytes(joined) > budget) break
  }
  return { text: best, partial: true }
}

function renderReadBody(body, budget) {
  const text = body.rawText
  if (bytes(text) <= budget) return { text, partial: false }
  if (budget <= 0) return { text: '', partial: true }
  const parsed = parseNativeRead(text)
  if (parsed !== null && parsed.rows.length > 0) {
    const head = `<path>${parsed.path}</path>\n<type>file</type>\n<content>\n`
    const close = '\n</content>'
    let rowsText = ''
    let best = null
    for (let shown = 0; shown <= parsed.rows.length; shown += 1) {
      if (shown > 0) rowsText += `${shown === 1 ? '' : '\n'}${parsed.rows[shown - 1].rawLine}`
      const note = readPartialNote(parsed.rows, shown)
      const candidate = `${head}${rowsText}${shown > 0 ? '\n\n' : ''}${note}${close}`
      if (bytes(candidate) <= budget) best = { text: candidate, shown }
      else if (bytes(`${head}${rowsText}`) > budget) break
    }
    if (best !== null) return { text: best.text, partial: true }
  }
  const note = '[partial results: native read output was omitted to fit the output budget; re-run native read with a narrower offset/limit, or native grep with a narrower pattern; the file may have changed.]'
  return { text: clipText(note, budget, ''), partial: true }
}

function opaqueReadNote() {
  return '[partial results: output was truncated at a complete line boundary; its format was not verified as a native read envelope. Re-run native read with a narrow offset/limit; the file may have changed.]'
}

function truncatedReadOpaque(text, budget) {
  return renderOpaquePrefix(text, budget, opaqueReadNote())
}

function renderRead(body, budget) {
  if (bytes(body.rawText) <= budget) return { text: body.rawText, partial: false }
  return body.nativeVerified === true ? renderReadBody(body, budget) : truncatedReadOpaque(body.rawText, budget)
}

function spillHintText(spill) {
  if (spill === null) return ''
  return `Host spill hint: ${spill.hintLine}`
}

function layoutPartialNote(layout, shownRows, shownGroups) {
  const next = layout.flatRows[shownRows]
  const nextText = next === undefined
    ? ''
    : ` Next omitted match: ${quotePreview(next.path, MAX_BODY_PREVIEW_PATH_BYTES)}:${next.lineNumber}.`
  return `[partial results: showing ${shownRows} of ${layout.totalRows} returned match rows in ${shownGroups} of ${layout.groups.length} file groups.${nextText} Continue with native grep using a narrower pattern/path/include, or native read with an exact offset/limit; files and search results may have changed.]`
}

function opaqueSearchNote() {
  return '[partial results: grep output was truncated at a complete line boundary; its format was not verified as an unmodified native grep result. Re-run native grep with a narrower pattern/path/include, or native read with an exact offset/limit; files may have changed.]'
}

function compactSearchNotice() {
  return '[partial results: grep output was omitted to fit the output budget; re-run native grep with a narrower path/pattern/include, or native read at an exact offset/limit; files may have changed.]'
}

function renderSearchTruncated(body, budget) {
  if (budget <= 0) return { text: '', partial: true }
  const notice = compactSearchNotice()
  const fullHint = spillHintText(body.hostSpill)
  const hint = bytes(notice) + 1 + bytes(fullHint) <= budget ? fullHint : ''
  const essential = hint === '' ? notice : `${notice}\n${hint}`
  const layout = body.mainLayout
  if (layout === null) {
    return renderOpaquePrefix(body.rawText, budget, opaqueSearchNote())
  }
  const suffix = hint === '' ? '' : `\n${hint}`
  const prefix = [layout.header]
  let used = bytes(layout.header) + 2 + bytes(suffix)
  let shownRows = 0
  let shownGroups = 0
  let note = layoutPartialNote(layout, 0, 0)
  groups: for (const group of layout.groups) {
    for (const [index, row] of group.rows.entries()) {
      const append = index === 0 ? `\n\n${group.path}\n${row.rawRow}` : `\n${row.rawRow}`
      const nextBytes = used + bytes(append)
      const nextGroups = index === 0 ? shownGroups + 1 : shownGroups
      const nextNote = layoutPartialNote(layout, shownRows + 1, nextGroups)
      if (nextBytes + bytes(nextNote) > budget) break groups
      prefix.push(append)
      used = nextBytes
      shownRows += 1
      shownGroups = nextGroups
      note = nextNote
    }
  }
  if (used + bytes(note) <= budget) {
    return { text: `${prefix.join('')}\n\n${note}${suffix}`, partial: true }
  }
  if (bytes(essential) <= budget) return { text: essential, partial: true }
  return { text: clipText(notice, budget, ''), partial: true }
}

function matchesVisibleHits(parsed, plan, offset = plan.offset, limit = plan.limit) {
  const first = parsed.rows[0]?.number
  if (parsed.footerKind === 'eof') {
    const last = parsed.rows.at(-1)?.number ?? 0
    for (let i = 0; i <= plan.end - plan.start; i += 1) {
      const number = plan.start + i
      if (number > last && plan.hits.has(number)) return false
    }
  }
  for (let i = 0; i < limit; i += 1) {
    const number = offset + i
    const hits = plan.hits.get(number)
    if (hits === undefined) continue
    const line = parsed.rows[number - first]?.text
    if (line === undefined) return false
    for (const hit of hits) {
      if (hit.preview ? !line.startsWith(hit.text.slice(0, -PREVIEW_SUFFIX.length)) : line !== hit.text) return false
    }
  }
  return true
}

function coversContext(source, plan) {
  const { parsed, path } = source
  if (parsed.footerKind === 'capped') return false
  if (path !== plan.path && parsed.path !== plan.path) return false
  if (!parsed.rows.length || parsed.rows[0].number > plan.start) return false
  if (parsed.rows.at(-1).number < plan.end && parsed.footerKind !== 'eof') return false
  return matchesVisibleHits(parsed, plan, plan.start, plan.end - plan.start + 1)
}

function sharedLabel(owners) {
  return owners.length > 1 ? ` (searches ${owners.map(index => index + 1).join(', ')})` : ''
}

function firstGap(plan) {
  for (let i = 0; i <= plan.end - plan.start; i += 1) {
    if (!plan.hits.has(plan.start + i)) return plan.start + i
  }
  return plan.start
}

function renderContextBlock({ plan, owners, requestIndex }, parsed) {
  const last = parsed.rows.at(-1).number
  const shared = sharedLabel(owners)
  const out = [`Context ${quotePreview(plan.path, 100)} lines ${plan.offset}-${last}${shared}:`, `<path>${parsed.path}</path>`]
  const replacements = new Map()
  let anchor
  for (const row of parsed.rows) {
    const hits = plan.hits.get(row.number)
    if (!hits) {
      out.push(row.rawLine)
      continue
    }
    const visible = hits.find(hit => hit.index === requestIndex) ?? hits.find(hit => owners.includes(hit.index))
    if (!visible) {
      out.push(`${row.number}: [see search ${hits[0].index + 1}]`)
      continue
    }
    const local = hits.filter(hit => owners.includes(hit.index) && hit.text === visible.text)
    const label = owners.length > 1 && local.length < owners.length ? ` [search ${local.map(hit => hit.index + 1).join(', ')}]` : ''
    out.push(`> ${visible.rawRow}${label}`)
    for (const hit of local) {
      if (hit.index === requestIndex) {
        anchor ??= hit
        replacements.set(hit, '')
      } else {
        replacements.set(hit, `Line ${row.number} (shared with search ${requestIndex + 1})`)
      }
    }
  }
  const missing = plan.offset > plan.start ? plan.start : last < plan.end && parsed.footerKind !== 'eof' ? last + 1 : null
  if (missing !== null) out.push(`[partial context: requested ${plan.start}-${plan.end}; use native read offset=${missing} for omitted lines.]`)
  replacements.set(anchor, out.join('\n'))
  const note = `[partial results: contextual reads were omitted to stay within the output budget${shared}; use native read offset=${firstGap(plan)} for ${quotePreview(plan.path, 80)}.]`
  return { requestIndex, owners, replacements, note, complete: missing === null }
}

// At most four actual reads: try larger subsets first, keeping the scheduling order on ties.
function subsets(items) {
  const choices = [[]]
  for (const item of items) choices.push(...choices.map(choice => [...choice, item]))
  return choices.sort((a, b) => b.length - a.length)
}

function contextSections(sections, blocks, selected, covered) {
  const replacements = new Map()
  const merged = new Set()
  for (const [hit, index] of covered ?? []) {
    merged.add(hit.index)
    replacements.set(hit, `Line ${hit.lineNumber} [read ${index + 1}]`)
  }
  const omissions = sections.map(() => [])
  for (const block of blocks) {
    if (selected.includes(block)) {
      for (const index of block.owners) merged.add(index)
      for (const [row, text] of block.replacements) replacements.set(row, text)
    } else {
      omissions[block.requestIndex].push(block.note)
    }
  }
  return sections.map(({ base, body }, index) => {
    if (!body) return base
    let text = covered && body.marked ? body.marked : body.rawText
    if (merged.has(index)) {
      const { header, groups } = body.mainLayout
      const files = groups.map(({ path, rows }) => {
        const ordered = [...rows].sort((a, b) => a.lineNumber - b.lineNumber)
        return [path, ...ordered.map(row => replacements.get(row) ?? row.rawRow).filter(Boolean)].join('\n')
      })
      text = [header, ...files].join('\n\n')
    }
    return [base, text, ...omissions[index]].join('\n')
  })
}

function renderSearch(body, budget) {
  if (bytes(body.rawText) <= budget) return { text: body.rawText, partial: body.intrinsicPartial }
  return renderSearchTruncated(body, budget)
}

function minimumBodyBytes(body) {
  if (body.kind === 'read') return Math.min(bytes(body.rawText), MIN_BODY_BUDGET)
  if (body.hostSpill !== null) {
    const hint = spillHintText(body.hostSpill)
    return Math.min(body.fullBytes, bytes(compactSearchNotice()) + 1 + bytes(hint))
  }
  return Math.min(body.fullBytes, MIN_BODY_BUDGET)
}

function forwardBatch(exec, batch, optional = false) {
  if (batch === null || typeof batch !== 'object') {
    if (optional) return
    throw contextError('slim_auto_read: host tools.execute returned no batch result')
  }
  if (Array.isArray(batch.additionalContexts) && batch.additionalContexts.length > 0) {
    if (typeof exec.deferContext !== 'function') {
      throw contextError('slim_auto_read: host ToolRunContext cannot forward additionalContexts')
    }
    for (const context of batch.additionalContexts) exec.deferContext(context)
  }
  if (batch.concluded === true) {
    if (typeof exec.concludeTurn !== 'function') {
      throw contextError('slim_auto_read: host ToolRunContext cannot forward a concluded turn')
    }
    exec.concludeTurn()
  }
}

async function runChildBatch(tools, input, exec, signal) {
  try {
    return await tools.execute(input)
  } catch (error) {
    const partial = error !== null && typeof error === 'object' ? error.partial : undefined
    if (partial !== undefined) {
      try { forwardBatch(exec, partial, true) } catch { /* preserve the host failure */ }
    }
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw abortError(error)
    throw error
  }
}

function collectChildResults(batch) {
  const results = new Map()
  if (Array.isArray(batch.results)) {
    for (const entry of batch.results) {
      if (entry !== null && typeof entry === 'object' && typeof entry.callId === 'string') {
        if (!results.has(entry.callId)) results.set(entry.callId, entry.result)
      }
    }
  }
  return results
}

function checkExecutionContext(exec, tool) {
  if (exec === null || typeof exec !== 'object') throw contextError('slim_auto_read requires a host ToolRunContext')
  if (exec.parent !== undefined) {
    throw contextError(
      'TOOL_CONTEXT_UNAVAILABLE: slim_auto_read cannot verify the read/grep bindings for this PTC step. '
      + PTC_READ_GUIDANCE,
    )
  }
  if (exec.host !== undefined && exec.host !== null) {
    throw contextError(
      'slim_auto_read requires the local Native host or auto-slim\'s synthetic Native PTC child root; '
      + 'exec.host targets a non-local execution host',
    )
  }
  const agent = exec.agent
  if (agent === null || (typeof agent !== 'object' && typeof agent !== 'function')) {
    throw contextError('slim_auto_read requires the current Agent')
  }
  const step = exec.toolStep
  if (step === null || typeof step !== 'object' || step.agent !== agent
    || !Array.isArray(step.declarations) || typeof step.declares !== 'function') {
    throw contextError('slim_auto_read requires the current real ToolStep belonging to the same Agent')
  }
  if (exec.definition === undefined || !derivesFromOwnedDefinition(exec.definition, tool)
    || !step.declares(exec.definition)) {
    throw contextError('slim_auto_read requires its own or an origin-derived definition declared in the current ToolStep')
  }
  const signal = exec.signal
  if (signal === null || typeof signal !== 'object' || typeof signal.aborted !== 'boolean') {
    throw contextError('slim_auto_read requires the caller AbortSignal')
  }
  return { agent, step, signal }
}

function roundRobin(queues) {
  const ordered = []
  for (let i = 0; queues.length > 0; i += 1) {
    queues = queues.filter(queue => i < queue.length)
    for (const queue of queues) ordered.push(queue[i])
  }
  return ordered
}

function planSearchContexts({ path, rows }, contextLines, hostReadLimit) {
  const windows = []
  const numbers = new Set(rows.map(row => row.lineNumber))
  let current
  for (const hit of [...numbers].sort((a, b) => a - b)) {
    let start = Math.max(1, hit - contextLines)
    const end = Math.min(Number.MAX_SAFE_INTEGER, hit + contextLines)
    if (current && start <= current.end + 1 && end - current.start < MAX_WINDOW_LINES) {
      current.end = end
    } else {
      if (current && start <= current.end) {
        // Keep a hit in both pieces so each read can be checked independently.
        current.end = Math.min(current.end, hit - 1)
        start = current.end + 1
      }
      current = { path, start, end, anchor: hit }
      windows.push(current)
    }
  }
  for (const plan of windows) {
    plan.limit = Math.min(plan.end - plan.start + 1, hostReadLimit ?? MAX_WINDOW_LINES)
    plan.offset = Math.max(plan.start, Math.min(plan.end - (plan.limit - 1), plan.anchor - Math.floor(plan.limit / 2)))
  }
  return windows
}

function chooseContexts(candidates, room) {
  // A read can fail or need an omission notice, never both.
  const first = candidates.slice(0, MAX_WINDOWS)
  for (const selected of subsets(first)) {
    let cost = selected.length * (MAX_ERROR_BYTES + 1)
    if (cost > room) continue
    const skipped = new Map()
    for (const item of candidates) {
      if (selected.includes(item)) continue
      const { plan, owners } = item
      for (const index of owners) {
        if (!skipped.has(index)) skipped.set(index, { plan, n: 0 })
        skipped.get(index).n += 1
      }
    }
    const warnings = new Map()
    const reason = selected.length === MAX_WINDOWS ? 'four-window limit' : 'output budget'
    for (const [index, { plan, n }] of skipped) {
      const note = warningLine(`${reason} omitted ${n} planned window${n === 1 ? '' : 's'}; use native read offset=${firstGap(plan)} for ${quotePreview(plan.path, 80)}.`)
      warnings.set(index, note)
      cost += 1 + bytes(note)
    }
    if (cost <= room) return { selected, warnings }
  }
  return null
}

function makeMissingResult() {
  return {
    isError: true,
    content: [{ type: 'text', text: 'Error: host tools.execute omitted this result' }],
    error: { message: 'missing host result', info: { name: 'SlimAutoReadHostResult', code: 'MISSING_RESULT' } },
  }
}

export function createSlimAutoReadTool({ defineTool, tools, getOptions, getSpillStore, isEnabled }) {
  if (typeof defineTool !== 'function') throw new TypeError('createSlimAutoReadTool: defineTool must be a function')
  if (tools === null || typeof tools !== 'object' || typeof tools.execute !== 'function') {
    throw new TypeError('createSlimAutoReadTool: tools.execute must be a function')
  }

  const tool = defineTool({
    name: TOOL_NAME,
    description:
      PTC_READ_GUIDANCE
      + ' On local Native roots only, batch reads or searches within configured limits to get lines around hits or read multiple known ranges; use read for one range or grep for matches only. '
      + 'Example: {"requests":[{"mode":"search","pattern":"resolveTarget","path":"lib","include":"*.js","context_lines":2}]}. context_lines defaults to 0. '
      + 'Search context is supplemented only for a strictly verified, complete, unmodified local Native grep result and at most four windows of 40 lines are read. '
      + 'The single text result is capped at the configured output budget (default 8 KiB) and labels omissions as partial results with continuation guidance. '
      + 'Partial results or omitted supplemental reads do not mean the search is complete or that the body was read: go back only for missing lines at the exact location, using a reliable continuation line number when available or narrowing the range otherwise. '
      + 'On INVALID_ARGS, fix the parameter named in the diagnostic instead of retrying unchanged. '
      + 'Use only host-authorized tools. Never bypass a denial.',
    parameters: {
      requests: {
        type: 'array',
        required: true,
        description: 'Read or search requests per batch: 1 to the configured maximum (default cap 4, hard cap 8). Requests run together after all inputs are validated.',
        items: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                mode: { type: 'string', const: 'read', required: true },
                path: { type: 'string', required: true, description: 'File path passed unchanged as native file_path.' },
                offset: { type: 'integer', description: '1-based first line; default 1.' },
                limit: { type: 'integer', description: 'Lines per read: 1 to the configured maximum (default cap 80, hard cap 500). Defaults to min(40, configured max lines). Host readLimit alignment may further reduce the limit.' },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                mode: { type: 'string', const: 'search', required: true },
                pattern: { type: 'string', required: true, description: 'Native ripgrep regular expression, passed unchanged.' },
                path: { type: 'string', description: 'Optional file or directory passed unchanged to native grep.' },
                include: { type: 'string', description: 'Optional single positive glob passed unchanged to native grep.' },
                context_lines: { type: 'integer', description: 'Surrounding lines per hit; integer 0-8, default 0.' },
              },
            },
          ],
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          summary: {
            type: 'object',
            required: true,
            additionalProperties: false,
            properties: {
              requestCount: { type: 'integer', required: true },
              errorCount: { type: 'integer', required: true },
              unverifiedCount: { type: 'integer', required: true },
              partial: { type: 'boolean', required: true },
              complete: { type: 'boolean', required: true },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    host: 'bound',
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { agent, step, signal } = checkExecutionContext(exec, tool)
      const options = resolveOptions(getOptions, agent)
      let requests = validateRequests(args, options)
      if (signal.aborted) throw abortError(signal.reason)
      const hostReadLimit = options.alignReadLimit ? discoverHostReadLimit(tools, agent) : undefined
      requests = alignReadRequests(requests, hostReadLimit)
      const maxOutputBytes = options.maxOutputBytes
      const invocationId = typeof exec.callId === 'string' && exec.callId.length > 0 ? exec.callId : randomUUID()
      const childId = phase => `slim_auto_read:${invocationId.length}:${invocationId}:${phase}`

      const mainCalls = requests.map((request, index) => ({
        type: 'tool-call',
        id: childId(`main:${index + 1}`),
        name: request.mode === 'read' ? 'read' : 'grep',
        arguments: JSON.stringify(nativeArguments(request)),
      }))

      const runBatch = calls => {
        if (isEnabled && !isEnabled(agent)) throw contextError('slim_auto_read is disabled for this session')
        return runChildBatch(tools, { calls, agent, toolStep: step, signal }, exec, signal)
      }
      const mainBatch = await runBatch(mainCalls)
      forwardBatch(exec, mainBatch)
      const mainResults = collectChildResults(mainBatch)
      const mainOutcomes = mainCalls.map(call => mainResults.get(call.id) ?? makeMissingResult())

      if (signal.aborted || mainOutcomes.some(isCancellationResult)) {
        throw abortError(signal.aborted ? signal.reason : undefined)
      }

      const proofs = requests.map((request, index) => {
        const result = mainOutcomes[index]
        if (!isRecord(result) || result.isError !== false || !isSingleTextResult(result)) {
          return { proof: null, spill: null, readStatus: null }
        }
        if (request.mode === 'read') {
          return { proof: null, spill: null, readStatus: proveNativeRead(request, result, result.content[0].text) }
        }
        const text = result.content[0].text
        const proof = proveCompleteGrep(result.value, text)
        const spill = proof === null ? proveHostSpill(result.value, text) : null
        return { proof, spill, readStatus: null }
      })

      const unverified = requests.map((request, index) => {
        const result = mainOutcomes[index]
        if (isRecord(result) && result.isError === true) return false
        const { proof, spill, readStatus } = proofs[index]
        return request.mode === 'read' ? readStatus === null : proof === null && spill === null
      })

      const unverifiedCount = unverified.filter(Boolean).length
      const intrinsicPartial = proofs.map(({ readStatus, spill }) => readStatus === 'capped' || spill !== null)
      const nativeReasons = []
      if (unverifiedCount) nativeReasons.push('native output unverified')
      if (intrinsicPartial.some(Boolean)) nativeReasons.push('native output partial')

      const mainConcluded = mainBatch.concluded === true
      const windowPlans = []
      const queues = new Map()
      const hitsByPath = new Map()
      const sources = []
      const covered = new Map()
      if (requests.some(request => request.context_lines > 0)) {
        for (const [index, { readStatus, proof }] of proofs.entries()) {
          if (readStatus !== null) {
            const parsed = parseNativeRead(mainOutcomes[index].content[0].text, requests[index].path)
            if (parsed !== null) sources.push({ index, path: requests[index].path, parsed, neighbors: new Set() })
          }
          for (const group of proof?.layout.groups ?? []) {
            if (!hitsByPath.has(group.path)) hitsByPath.set(group.path, new Map())
            const hits = hitsByPath.get(group.path)
            for (const row of group.rows) {
              if (!hits.has(row.lineNumber)) hits.set(row.lineNumber, [])
              row.index = index
              hits.get(row.lineNumber).push(row)
            }
          }
        }
      }
      const warningLists = requests.map((_, index) => unverified[index] ? [warningLine(UNVERIFIED_NOTE)] : [])
      let skippedContext = false
      for (let index = 0; index < requests.length; index += 1) {
        const request = requests[index]
        if (request.mode !== 'search' || request.context_lines <= 0) continue
        const result = mainOutcomes[index]
        const { proof, spill } = proofs[index]
        if (unverified[index] || spill !== null) skippedContext = true
        if (!isRecord(result) || result.isError !== false) continue
        if (proof === null) {
          if (spill === null) {
            warningLists[index] = [warningLine(`${UNVERIFIED_CONTEXT_NOTE} ${UNVERIFIED_NOTE}`)]
          } else {
            warningLists[index].push(warningLine(spill.hasLocator
              ? 'native grep was truncated or partial, so no extra read was attempted for its context. Use the host spill hint below if shown, or native read at the exact hit lines; files may have changed.'
              : 'native grep was truncated, partial, or not verifiably unchanged by host policy, so no extra read was attempted for its context. Re-run native read or grep with a narrower path/pattern/include; no verified host locator is available, and files may have changed.'))
          }
          continue
        }
        if (proof.layout.totalRows === 0) continue
        const files = proof.layout.groups.map(group => {
          const plans = planSearchContexts(group, request.context_lines, hostReadLimit)
          return plans.filter(plan => {
            plan.hits = hitsByPath.get(plan.path)
            const source = sources.find(source => coversContext(source, plan))
            if (!source) return true
            for (let i = 0; i <= plan.end - plan.start; i += 1) {
              for (const hit of plan.hits.get(plan.start + i) ?? []) {
                if (hit.index === index) covered.set(hit, source.index)
                else source.neighbors.add(hit)
              }
            }
            return false
          })
        })
        if (mainConcluded && files.some(plans => plans.length > 0)) {
          skippedContext = true
          warningLists[index].push(warningLine('the main grep batch concluded the turn, so no supplemental context read was attempted; hit lines are shown without extra context. Use native read around exact hit lines only if the host authorizes another turn.'))
          continue
        }
        queues.set(index, roundRobin(files).map(plan => ({ plan, requestIndex: index })))
      }

      const candidates = new Map()
      for (const { plan, requestIndex } of roundRobin([...queues.values()])) {
        const args = JSON.stringify({ file_path: plan.path, offset: plan.offset, limit: plan.limit })
        const existing = candidates.get(args)
        if (existing) {
          existing.owners.push(requestIndex)
          existing.plan.start = Math.min(existing.plan.start, plan.start)
          existing.plan.end = Math.max(existing.plan.end, plan.end)
        } else {
          candidates.set(args, { requestIndex, plan, owners: [requestIndex], args })
        }
      }

      const overhead = header => bytes(header) + 2 * requests.length
      const mainTexts = mainOutcomes.map(result => result.isError === true ? '' : visibleText(result))
      const markedReads = new Map()
      for (const { index, parsed, path, neighbors } of sources) {
        const marks = new Map()
        const lines = mainTexts[index].split('\n')
        for (const [i, row] of parsed.rows.entries()) {
          const requested = hitsByPath.get(path)?.get(row.number)
          const actual = path !== parsed.path ? hitsByPath.get(parsed.path)?.get(row.number) : undefined
          const hits = requested && actual ? requested.concat(actual) : requested ?? actual
          if (!hits) continue
          const neighbor = hits.find(hit => neighbors.has(hit))
          if (neighbor) marks.set(i, `${row.number}: [see search ${neighbor.index + 1}]`)
          // Only identical public versions can point to the most restrictive context preview.
          let preview
          for (const hit of hits) {
            if (hit.preview && (neighbor || requests[hit.index].context_lines > 0) && (!preview || hit.text.length < preview.text.length)
              && row.text.startsWith(hit.text.slice(0, -PREVIEW_SUFFIX.length))) preview = hit
          }
          if (preview) lines[i + 3] = `${row.number}: ${preview.text}`
          for (const hit of hits) {
            if (covered.get(hit) !== index) continue
            if (hit.text === (preview?.text ?? row.text)) marks.set(i, `> ${hit.rawRow}`)
            else covered.delete(hit)
          }
        }
        mainTexts[index] = lines.join('\n')
        if (!marks.size) continue
        for (const [i, text] of marks) lines[i + 3] = text
        markedReads.set(index, lines.join('\n'))
      }
      const titles = requests.map((request, index) => headerLine(request, index, requests.length))
      const primaryErrors = mainOutcomes.map((result, index) => result.isError === true
        ? [errorSummary(`[${index + 1}/${requests.length}]`, mainCalls[index].name, result)] : [])
      let reserveMainFull = false
      if (queues.size > 0) {
        // Leave room for a context gap if a planned read fails, not a batch truncation.
        const plannedHeader = resultHeader(nativeReasons, skippedContext || candidates.size > 0)
        let room = maxOutputBytes - overhead(plannedHeader)
        for (const [index, title] of titles.entries()) {
          room -= bytes([title, ...primaryErrors[index], ...warningLists[index]].join('\n'))
          if (!primaryErrors[index].length) room -= 1 + bytes(mainTexts[index])
        }
        reserveMainFull = room >= 0
        const choice = chooseContexts([...candidates.values()], room)
        if (choice !== null) {
          for (const [index, note] of choice.warnings) warningLists[index].push(note)
          for (const item of choice.selected) {
            const sequence = windowPlans.length + 1
            windowPlans.push({ ...item, call: {
              type: 'tool-call',
              id: childId(`ctx:${item.requestIndex + 1}:${sequence}`),
              name: 'read',
              arguments: item.args,
            } })
          }
        } else if (!reserveMainFull) {
          for (const [index, plans] of queues) {
            if (!plans.length) continue
            warningLists[index].push(warningLine('supplemental context reads were not attempted because all primary results cannot be shown in full; hit lines are prioritized. Use native read around exact hit lines in a smaller request; files may have changed.'))
          }
        }
      }

      const supplementalResults = new Map()
      if (windowPlans.length > 0) {
        if (signal.aborted) throw abortError(signal.reason)
        const supplemental = await runBatch(windowPlans.map(item => item.call))
        forwardBatch(exec, supplemental)
        for (const [callId, result] of collectChildResults(supplemental)) {
          if (!supplementalResults.has(callId)) supplementalResults.set(callId, result)
        }
        for (const item of windowPlans) {
          const result = supplementalResults.get(item.call.id) ?? makeMissingResult()
          if (signal.aborted || isCancellationResult(result)) {
            throw abortError(signal.aborted ? signal.reason : undefined)
          }
        }
      }

      const blocks = []
      const supplementalErrors = new Map(requests.map((_, index) => [index, []]))
      for (const item of windowPlans) {
        const result = supplementalResults.get(item.call.id) ?? makeMissingResult()
        const { plan, requestIndex } = item
        const label = `context ${quotePreview(plan.path, 48)} lines ${plan.offset}-${plan.offset + (plan.limit - 1)}${sharedLabel(item.owners)}`
        if (result.isError === true) {
          supplementalErrors.get(requestIndex).push(errorSummary(label, 'read', result))
          continue
        }
        const text = visibleText(result)
        const status = proveNativeRead({ mode: 'read', path: plan.path, offset: plan.offset, limit: plan.limit }, result, text)
        const parsed = status === null ? null : parseNativeRead(text, plan.path)
        if (parsed === null || !matchesVisibleHits(parsed, plan)) {
          const reason = parsed === null ? 'native read not verified' : 'grep hit missing or changed'
          warningLists[requestIndex].push(warningLine(`${label}: ${reason}; context omitted. Check native read offset=${plan.start}.`))
          continue
        }
        blocks.push(renderContextBlock(item, parsed))
      }

      const sections = []
      for (let index = 0; index < requests.length; index += 1) {
        const request = requests[index]
        const result = mainOutcomes[index]
        const errors = primaryErrors[index]
        let body = null
        if (result.isError !== true) {
          const rawText = mainTexts[index]
          if (request.mode === 'read') {
            const { readStatus } = proofs[index]
            body = { kind: 'read', rawText, marked: markedReads.get(index), nativeVerified: readStatus !== null }
          } else {
            body = {
              kind: 'search',
              rawText,
              mainLayout: proofs[index].proof?.layout ?? proofs[index].spill?.layout ?? null,
              hostSpill: proofs[index].spill,
              intrinsicPartial: intrinsicPartial[index],
              fullBytes: bytes(rawText),
            }
          }
          errors.push(...supplementalErrors.get(index))
        }
        const warnings = warningLists[index]
        sections.push({
          base: [titles[index], ...errors, ...warnings].join('\n'),
          body,
          errors,
          warnings,
        })
      }

      const contextGaps = skippedContext || candidates.size > blocks.length || blocks.some(block => !block.complete)
      const fullHeader = resultHeader(nativeReasons, contextGaps)
      const budgetHeader = resultHeader(nativeReasons, contextGaps, maxOutputBytes)
      const fullSections = reserveMainFull
        ? contextSections(sections, blocks, blocks, covered)
        : sections.map(({ base, body }) => body?.rawText ? `${base}\n${body.rawText}` : base)
      const size = (texts, header) => overhead(header) + texts.reduce((total, text) => total + bytes(text), 0)
      let renderedSections = fullSections
      let budgetTruncated = size(fullSections, fullHeader) > maxOutputBytes
      if (budgetTruncated && reserveMainFull) {
        for (const selected of subsets(blocks)) {
          const truncated = selected.length < blocks.length
          const header = truncated ? budgetHeader : fullHeader
          let texts = contextSections(sections, blocks, selected, covered)
          if (covered.size && size(texts, header) > maxOutputBytes) texts = contextSections(sections, blocks, selected)
          if (size(texts, header) <= maxOutputBytes) {
            budgetTruncated = truncated
            renderedSections = texts
            break
          }
        }
      } else if (budgetTruncated) {
        renderedSections = []
        const bodyIndexes = []
        for (let index = 0; index < sections.length; index += 1) {
          if (sections[index].body !== null) bodyIndexes.push(index)
        }
        let mandatory = overhead(budgetHeader)
        for (const section of sections) {
          mandatory += bytes(section.base)
          if (section.body !== null) mandatory += 1
        }
        const budgets = new Map()
        let available = maxOutputBytes - mandatory
        const minimums = new Map(bodyIndexes.map(index => [index, minimumBodyBytes(sections[index].body)]))
        let minimumTotal = 0
        for (const value of minimums.values()) minimumTotal += value
        if (available < minimumTotal) {
          const share = bodyIndexes.length === 0 ? 0 : Math.max(0, Math.floor(available / bodyIndexes.length))
          for (const index of bodyIndexes) budgets.set(index, share)
        } else {
          for (const index of bodyIndexes) budgets.set(index, minimums.get(index))
          available -= minimumTotal
          const needs = new Map(bodyIndexes.map(index => {
            const body = sections[index].body
            const full = body.kind === 'read' ? bytes(body.rawText) : body.fullBytes
            return [index, Math.max(0, full - budgets.get(index))]
          }))
          while (available > 0) {
            const active = bodyIndexes.filter(index => needs.get(index) > 0)
            if (active.length === 0) break
            const share = Math.floor(available / active.length)
            if (share === 0) break
            for (const index of active) {
              const take = Math.min(share, needs.get(index))
              budgets.set(index, budgets.get(index) + take)
              needs.set(index, needs.get(index) - take)
              available -= take
            }
          }
        }

        for (let index = 0; index < sections.length; index += 1) {
          const section = sections[index]
          if (section.body === null) {
            renderedSections.push(section.base)
            continue
          }
          const budget = budgets.get(index) ?? 0
          const rendered = section.body.kind === 'read'
            ? renderRead(section.body, budget)
            : renderSearch(section.body, budget)
          renderedSections.push(rendered.text === '' ? section.base : `${section.base}\n${rendered.text}`)
        }
      }
      const header = budgetTruncated ? budgetHeader : fullHeader
      let output = [header, ...renderedSections].join('\n\n')
      const compactOutput = limit => {
        const fallback = blocks.length ? contextSections(sections, blocks, []) : renderedSections
        const together = [budgetHeader, ...fallback].join('\n\n')
        if (bytes(together) <= limit) return together
        const share = Math.floor((limit - overhead(budgetHeader)) / sections.length)
        const compactSections = sections.map((section, index) => {
          const full = blocks.length ? fallback[index] : fullSections[index]
          if (bytes(full) <= share) return full
          const rendered = fallback[index]
          if (rendered !== section.base && bytes(rendered) <= share) return rendered
          const budget = share - bytes(section.base) - 1
          if (!blocks.length && section.body && budget >= MIN_BODY_BUDGET) {
            const render = section.body.kind === 'read' ? renderRead : renderSearch
            return `${section.base}\n${render(section.body, budget).text}`
          }
          if (blocks.length && section.body) {
            const primary = `${section.base}\n${section.body.rawText}`
            if (bytes(primary) <= share) return primary
          }
          const result = mainOutcomes[index]
          const label = `[${index + 1}/${requests.length}] ${requests[index].mode}`
          const status = result.isError === true ? `ERROR code=${JSON.stringify(safeField(errorCode(result), 'unknown'))}`
            : section.errors.length > 0 ? 'context error; result omitted'
            : unverified[index] ? 'unverified result omitted' : 'result omitted'
          const title = section.base.split('\n', 1)[0]
          const titled = `${title}\n${status}`
          const prefix = bytes(titled) <= share ? titled : `${label} ${status}`
          const detail = section.errors[0] ?? section.warnings[0]
          const room = share - bytes(prefix) - 1
          return detail === undefined || room <= 3 ? prefix : `${prefix}\n${clipText(detail, room)}`
        })
        return [budgetHeader, ...compactSections].join('\n\n')
      }
      if (bytes(output) > maxOutputBytes) {
        budgetTruncated = true
        output = compactOutput(maxOutputBytes)
      }
      if (options.spill && budgetTruncated) {
        const fullText = [fullHeader, ...fullSections].join('\n\n')
        const ref = await saveSpill(exec, getSpillStore, fullText)
        if (ref !== null) {
          const fallback = blocks.length ? [budgetHeader, ...contextSections(sections, blocks, [])].join('\n\n') : undefined
          output = attachSpillNotice(output, ref, maxOutputBytes, compactOutput, fallback)
        }
      }
      const errorCount = mainOutcomes.filter(result => isRecord(result) && result.isError === true).length
      const hasOmissions = nativeReasons.length > 0 || contextGaps || budgetTruncated
      return {
        text: output,
        summary: {
          requestCount: requests.length,
          errorCount,
          unverifiedCount,
          partial: hasOmissions,
          complete: errorCount === 0 && unverifiedCount === 0 && !hasOmissions,
        },
      }
    },
  })
  return tool
}
