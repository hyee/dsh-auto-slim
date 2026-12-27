// Bounded Native read/search composite for direct local Native calls and auto-slim's
// synthetic Native root for non-write PTC children. Genuine PTC binding nesting is
// unavailable on this host. Every downstream call goes through the host
// ToolsService.execute pipeline (same Agent, ToolStep and signal).

import { randomUUID } from 'node:crypto'

import { derivesFromOwnedDefinition } from './ptc-surface.js'

const TOOL_NAME = 'slim_auto_read'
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
const SPILL_NOTICE_SUFFIX = ' ... [inline result clipped; full text saved at locator below]'
const CONTEXT_OMISSION_NOTE = '[partial results: one or more contextual reads were omitted to stay within the output budget; use native read with an exact offset/limit around the missing lines; files may have changed.]'
const UNVERIFIED_NOTE = 'the visible output could not be verified against host results; only visible text is shown. Use native read/grep for authoritative content.'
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

function resolveOptions(getOptions) {
  try {
    return normalizeOptions(typeof getOptions === 'function' ? getOptions() : undefined)
  } catch {
    return normalizeOptions(undefined)
  }
}

function budgetLabel(maxBytes) {
  return maxBytes % 1024 === 0 ? `${maxBytes / 1024} KiB` : `${maxBytes}-byte`
}

function partialHeader(maxOutputBytes) {
  return `slim_auto_read partial results (${budgetLabel(maxOutputBytes)} UTF-8 cap)`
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

function fullBodyText(body) {
  if (body === null) return ''
  if (body.kind === 'read') return body.rawText
  const rowSeparator = body.contextBlocks.length > 0 ? '\n\n' : ''
  return `${body.rawText}${rowSeparator}${body.contextBlocks.map(block => block.text).join('\n\n')}`
}

function cleanSpillField(value) {
  return value.replace(CONTROL_CHARS, ' ').trim()
}

function spillNoticeText(ref) {
  const notice = `[slim_auto_read full result saved at ${cleanSpillField(ref.locator)}\n${cleanSpillField(ref.retrievalHint)}]`
  return clipText(notice, MAX_SPILL_HINT_BYTES, '... [spill notice truncated]')
}

function attachSpillNotice(output, ref, maxOutputBytes, compactOutput) {
  const notice = spillNoticeText(ref)
  if (notice === '') return output
  const room = maxOutputBytes - bytes('\n\n') - bytes(notice)
  if (room <= 0) return clipText(notice, maxOutputBytes, '')
  const prefix = bytes(output) > room && compactOutput !== undefined
    ? compactOutput(room)
    : clipText(output, room, SPILL_NOTICE_SUFFIX)
  const combined = `${prefix}\n\n${notice}`
  return bytes(combined) <= maxOutputBytes ? combined : clipText(combined, maxOutputBytes, '')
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
    if (typeof ref.locator !== 'string' || ref.locator.length === 0) return null
    if (typeof ref.retrievalHint !== 'string' || ref.retrievalHint.length === 0) return null
    if (cleanSpillField(ref.locator).length === 0 || cleanSpillField(ref.retrievalHint).length === 0) return null
    return ref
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
    return text === 'No matches found' ? { layout: makeLayout('', [], text), matches: [] } : null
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
    }
  }
  return { layout: makeLayout(header, groups, text), matches: canonical.matches }
}

function isNativePreview(display, full) {
  if (display === full) return true
  const suffix = ' (line truncated)'
  if (!display.endsWith(suffix)) return false
  const prefix = display.slice(0, -suffix.length)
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

function parseNativeRead(text) {
  const envelope = /^<path>([^\n]*)<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>$/.exec(text)
  if (envelope === null) return null
  const path = envelope[1]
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
  return `Host spill hint: ${clipText(spill.hintLine, MAX_SPILL_HINT_BYTES, '... [hint truncated]')}`
}

function layoutPartialNote(layout, shownRows, shownGroups, contextsOmitted) {
  const next = layout.flatRows[shownRows]
  const nextText = next === undefined
    ? ''
    : ` Next omitted match: ${quotePreview(next.path, MAX_BODY_PREVIEW_PATH_BYTES)}:${next.lineNumber}.`
  const contextText = contextsOmitted ? ' Context reads were also omitted from this display.' : ''
  return `[partial results: showing ${shownRows} of ${layout.totalRows} returned match rows in ${shownGroups} of ${layout.groups.length} file groups.${nextText} Continue with native grep using a narrower pattern/path/include, or native read with an exact offset/limit; files and search results may have changed.${contextText}]`
}

function opaqueSearchNote() {
  return '[partial results: grep output was truncated at a complete line boundary; its format was not verified as an unmodified native grep result. Re-run native grep with a narrower pattern/path/include, or native read with an exact offset/limit; files may have changed.]'
}

function compactSearchNotice() {
  return '[partial results: grep output was omitted to fit the output budget; re-run native grep with a narrower path/pattern/include, or native read at an exact offset/limit; files may have changed.]'
}

function renderSearchTruncated(body, budget, contextsOmitted) {
  if (budget <= 0) return { text: '', partial: true }
  const hint = spillHintText(body.hostSpill)
  const notice = compactSearchNotice()
  const essential = hint === '' ? notice : `${notice}\n${hint}`
  const layout = body.mainLayout
  if (layout === null) {
    return renderOpaquePrefix(body.rawText, budget, opaqueSearchNote())
  }
  let best = null
  const initialNote = layoutPartialNote(layout, 0, 0, contextsOmitted)
  const initialCandidate = `${layout.header}\n\n${initialNote}${hint === '' ? '' : `\n${hint}`}`
  if (bytes(initialCandidate) <= budget) best = { prefix: layout.header, rows: 0, groups: 0 }
  let prefix = layout.header
  let shownRows = 0
  let shownGroups = 0
  let stop = false
  for (const group of layout.groups) {
    if (stop) break
    for (let rowIndex = 0; rowIndex < group.rows.length; rowIndex += 1) {
      const row = group.rows[rowIndex]
      let candidate
      if (rowIndex === 0) {
        candidate = `${prefix}\n\n${group.path}\n${row.rawRow}`
      } else {
        candidate = `${prefix}\n${row.rawRow}`
      }
      const nextRows = shownRows + 1
      const nextGroups = rowIndex === 0 ? shownGroups + 1 : shownGroups
      const note = layoutPartialNote(layout, nextRows, nextGroups, contextsOmitted)
      const fullCandidate = `${candidate}\n\n${note}${hint === '' ? '' : `\n${hint}`}`
      if (bytes(fullCandidate) <= budget) {
        prefix = candidate
        shownRows = nextRows
        shownGroups = nextGroups
        best = { prefix, rows: shownRows, groups: shownGroups }
      } else {
        stop = true
        break
      }
    }
  }
  if (best !== null) {
    const note = layoutPartialNote(layout, best.rows, best.groups, contextsOmitted)
    return { text: `${best.prefix}\n\n${note}${hint === '' ? '' : `\n${hint}`}`, partial: true }
  }
  if (bytes(essential) <= budget) return { text: essential, partial: true }
  if (hint !== '' && bytes(notice) + 1 < budget) {
    const room = budget - bytes(notice) - 1
    return { text: `${notice}\n${clipText(hint, room, '')}`, partial: true }
  }
  return { text: clipText(notice, budget, ''), partial: true }
}

function renderContextBlock(entry) {
  const plan = entry.plan
  const text = entry.rawText
  const title = `Context ${quotePreview(plan.path, 100)} lines ${plan.start}-${plan.end}`
  const parsed = parseNativeRead(text)
  if (parsed === null) {
    return {
      text: `${title} (not verified as an unmodified native read envelope; matched lines could not be filtered):\n${text}`,
      complete: false,
    }
  }
  const out = [`${title} (grep hit lines are already shown above and are omitted here):`, `<path>${parsed.path}</path>`]
  let shown = 0
  for (const row of parsed.rows) {
    if (plan.omitLines.has(row.number)) continue
    out.push(row.rawLine)
    shown += 1
  }
  if (shown === 0) out.push('(No non-hit lines were returned in this window.)')
  let complete = true
  const lastNumber = parsed.rows.length === 0 ? plan.start - 1 : parsed.rows[parsed.rows.length - 1].number
  const shorterThanRequested = lastNumber < plan.end
  if (parsed.footerKind === 'capped' || (shorterThanRequested && parsed.footerKind !== 'eof')) {
    complete = false
    out.push(`[partial context: native read returned lines through ${lastNumber} of the requested window ${plan.start}-${plan.end}; re-run native read with a narrower exact range; the file may have changed.]`)
  }
  return { text: out.join('\n'), complete }
}

function renderSearch(body, budget) {
  const rowSeparator = body.contextBlocks.length > 0 ? '\n\n' : ''
  const full = `${body.rawText}${rowSeparator}${body.contextBlocks.map(block => block.text).join('\n\n')}`
  const fullPartial = body.intrinsicPartial || body.contextBlocks.some(block => !block.complete)
  if (bytes(full) <= budget) return { text: full, partial: fullPartial }
  if (budget <= 0) return { text: '', partial: true }
  if (body.contextBlocks.length === 0) return renderSearchTruncated(body, budget, false)
  const omissionNote = CONTEXT_OMISSION_NOTE
  const rawBytes = bytes(body.rawText)
  if (rawBytes + 2 + bytes(omissionNote) <= budget) {
    let out = body.rawText
    let used = rawBytes
    for (const block of body.contextBlocks) {
      const addition = `\n\n${block.text}`
      if (used + bytes(addition) + 2 + bytes(omissionNote) <= budget) {
        out += addition
        used += bytes(addition)
      } else {
        break
      }
    }
    return { text: `${out}\n\n${omissionNote}`, partial: true }
  }
  return renderSearchTruncated(body, budget, true)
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
      'slim_auto_read requires a direct local Native call or auto-slim\'s synthetic Native root for non-write PTC children; '
      + 'genuine PTC binding nesting (exec.parent) is unavailable on this host',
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

function planSearchContexts(matches, contextLines) {
  if (contextLines <= 0 || matches.length === 0) return []
  const byPath = new Map()
  for (const match of matches) {
    let lines = byPath.get(match.path)
    if (lines === undefined) {
      lines = new Set()
      byPath.set(match.path, lines)
    }
    lines.add(match.lineNumber)
  }
  const windows = []
  for (const [path, omitLines] of byPath) {
    const hits = [...omitLines].sort((a, b) => a - b)
    let current
    const flush = () => {
      if (current === undefined) return
      windows.push({ path, start: current.start, end: current.end, omitLines })
      current = undefined
    }
    for (const hit of hits) {
      const start = Math.max(1, hit - contextLines)
      const end = Math.min(Number.MAX_SAFE_INTEGER, hit + contextLines)
      if (current !== undefined && start <= current.end + 1
        && Math.max(current.end, end) - current.start + 1 <= MAX_WINDOW_LINES) {
        current.end = Math.max(current.end, end)
      } else {
        flush()
        current = { start, end }
      }
    }
    flush()
  }
  return windows
}

function makeMissingResult() {
  return {
    isError: true,
    content: [{ type: 'text', text: 'Error: host tools.execute omitted this result' }],
    error: { message: 'missing host result', info: { name: 'SlimAutoReadHostResult', code: 'MISSING_RESULT' } },
  }
}

export function createSlimAutoReadTool({ defineTool, tools, getOptions, getSpillStore }) {
  if (typeof defineTool !== 'function') throw new TypeError('createSlimAutoReadTool: defineTool must be a function')
  if (tools === null || typeof tools !== 'object' || typeof tools.execute !== 'function') {
    throw new TypeError('createSlimAutoReadTool: tools.execute must be a function')
  }

  const tool = defineTool({
    name: TOOL_NAME,
    description:
      'Bounded local Native batch for reading files and searching contents in one call. Use 1-8 requests (default 4), mixed freely. '
      + 'Choose native read for one known line range, or grep to find matches only; prefer slim_auto_read only when you need neighboring lines around hits or have multiple independent known line ranges. '
      + 'Example: {"requests":[{"mode":"search","pattern":"resolveTarget","path":"lib","include":"*.js","context_lines":2}]}. context_lines defaults to 0. '
      + 'Search context is supplemented only for a strictly verified, complete, unmodified local Native grep result and at most four windows of 40 lines are read. '
      + 'The single text result is capped at the configured output budget (default 8 KiB) and labels omissions as partial results with continuation guidance. '
      + 'Partial results or omitted supplemental reads do not mean the search is complete or that the body was read: go back only for missing lines at the exact location, using a reliable continuation line number when available or narrowing the range otherwise. '
      + 'On INVALID_ARGS, fix the parameter named in the diagnostic instead of retrying unchanged. '
      + 'If the tool is unavailable or a host policy explicitly denies a call, use native read/grep only through entries the host has already authorized; never bypass an explicit denial.',
    parameters: {
      requests: {
        type: 'array',
        required: true,
        description: 'One to eight read or search requests (default maximum 4), executed together after all inputs are validated.',
        items: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                mode: { type: 'string', const: 'read', required: true },
                path: { type: 'string', required: true, description: 'File path passed unchanged as native file_path.' },
                offset: { type: 'integer', description: '1-based first line; default 1.' },
                limit: { type: 'integer', description: 'Number of lines; 1-500, default min(40, configured max lines); host readLimit alignment may lower it.' },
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
      const options = resolveOptions(getOptions)
      let requests = validateRequests(args, options)
      const { agent, step, signal } = checkExecutionContext(exec, tool)
      if (signal.aborted) throw abortError(signal.reason)
      const hostReadLimit = options.alignReadLimit ? discoverHostReadLimit(tools, agent) : undefined
      requests = alignReadRequests(requests, hostReadLimit)
      const maxOutputBytes = options.maxOutputBytes
      const partialHeaderText = partialHeader(maxOutputBytes)
      const invocationId = typeof exec.callId === 'string' && exec.callId.length > 0 ? exec.callId : randomUUID()
      const childId = phase => `slim_auto_read:${invocationId.length}:${invocationId}:${phase}`

      const mainCalls = requests.map((request, index) => ({
        type: 'tool-call',
        id: childId(`main:${index + 1}`),
        name: request.mode === 'read' ? 'read' : 'grep',
        arguments: JSON.stringify(nativeArguments(request)),
      }))

      const mainBatch = await runChildBatch(tools, {
        calls: mainCalls,
        agent,
        toolStep: step,
        signal: exec.signal,
      }, exec, signal)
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

      const mainConcluded = mainBatch.concluded === true
      let remainingWindows = MAX_WINDOWS
      const windowPlans = []
      const candidatePlans = []
      const candidateMeta = new Map()
      const warningLists = requests.map((_, index) => unverified[index] ? [warningLine(UNVERIFIED_NOTE)] : [])
      const candidateWarnings = requests.map(() => [])
      for (let index = 0; index < requests.length; index += 1) {
        const request = requests[index]
        if (request.mode !== 'search') continue
        const result = mainOutcomes[index]
        if (!isRecord(result) || result.isError !== false) continue
        const { proof, spill } = proofs[index]
        if (request.context_lines <= 0) continue
        if (proof === null) {
          if (spill === null) {
            warningLists[index] = [warningLine(`${UNVERIFIED_CONTEXT_NOTE} ${UNVERIFIED_NOTE}`)]
          } else {
            warningLists[index].push(warningLine(spill.hasLocator
              ? 'native grep was truncated or partial, so no extra read was attempted for its context. Use the host spill hint below or native read at the exact hit lines; files may have changed.'
              : 'native grep was truncated, partial, or not verifiably unchanged by host policy, so no extra read was attempted for its context. Re-run native read or grep with a narrower path/pattern/include; no verified host locator is available, and files may have changed.'))
          }
          continue
        }
        const local = planSearchContexts(proof.matches, request.context_lines)
        if (local.length === 0) continue
        if (mainConcluded) {
          warningLists[index].push(warningLine('the main grep batch concluded the turn, so no supplemental context read was attempted; hit lines are shown without extra context. Use native read around exact hit lines only if the host authorizes another turn.'))
          continue
        }
        const take = local.slice(0, remainingWindows)
        remainingWindows -= take.length
        const omitted = local.length - take.length
        candidateMeta.set(index, { local: local.length, take: take.length, omitted })
        if (omitted > 0) {
          candidateWarnings[index].push(warningLine(`the four supplemental-context-window limit omitted ${omitted} planned window${omitted === 1 ? '' : 's'} for this search. Hit lines remain in the grep output; use native read around the remaining hits; files may have changed.`))
        }
        for (const plan of take) candidatePlans.push({ requestIndex: index, plan })
      }

      let reserveMainFull = false
      if (candidatePlans.length === 0) {
        for (let index = 0; index < requests.length; index += 1) warningLists[index].push(...candidateWarnings[index])
      } else {
        let gateBytes = bytes(partialHeaderText) + 2 + 2 * (requests.length - 1)
        for (let index = 0; index < requests.length; index += 1) {
          const request = requests[index]
          const result = mainOutcomes[index]
          const parts = [headerLine(request, index, requests.length)]
          if (result.isError === true) {
            parts.push(errorSummary(`[${index + 1}/${requests.length}]`, request.mode === 'read' ? 'read' : 'grep', result))
          }
          parts.push(...warningLists[index], ...candidateWarnings[index])
          gateBytes += bytes(parts.join('\n'))
          if (result.isError !== true) gateBytes += 1 + bytes(visibleText(result))
        }
        for (const meta of candidateMeta.values()) {
          if (meta.take > 0) gateBytes += 2 + bytes(CONTEXT_OMISSION_NOTE)
        }
        gateBytes += candidatePlans.length * (MAX_ERROR_BYTES + 1)
        if (gateBytes <= maxOutputBytes) {
          reserveMainFull = true
          for (let index = 0; index < requests.length; index += 1) warningLists[index].push(...candidateWarnings[index])
          for (const item of candidatePlans) {
            const sequence = windowPlans.length + 1
            const windowLimit = item.plan.end - item.plan.start + 1
            windowPlans.push({
              requestIndex: item.requestIndex,
              plan: item.plan,
              call: {
                type: 'tool-call',
                id: childId(`ctx:${item.requestIndex + 1}:${sequence}`),
                name: 'read',
                arguments: JSON.stringify({
                  file_path: item.plan.path,
                  offset: item.plan.start,
                  limit: hostReadLimit === undefined ? windowLimit : Math.min(windowLimit, hostReadLimit),
                }),
              },
            })
          }
        } else {
          for (const index of candidateMeta.keys()) {
            warningLists[index].push(warningLine(`supplemental context reads were not attempted because all primary results cannot be shown in full within the ${budgetLabel(maxOutputBytes)} output cap; hit lines are prioritized. Use native read around exact hit lines in a smaller request; files may have changed.`))
          }
        }
      }

      const supplementalResults = new Map()
      if (windowPlans.length > 0) {
        if (signal.aborted) throw abortError(signal.reason)
        const supplemental = await runChildBatch(tools, {
          calls: windowPlans.map(item => item.call),
          agent,
          toolStep: step,
          signal: exec.signal,
        }, exec, signal)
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

      const contextEntries = new Map(requests.map((_, index) => [index, []]))
      const supplementalErrors = new Map(requests.map((_, index) => [index, []]))
      for (const item of windowPlans) {
        const result = supplementalResults.get(item.call.id) ?? makeMissingResult()
        if (result.isError === true) {
          const label = `context ${quotePreview(item.plan.path, 48)} lines ${item.plan.start}-${item.plan.end}`
          supplementalErrors.get(item.requestIndex).push(errorSummary(label, 'read', result))
        } else {
          contextEntries.get(item.requestIndex).push({ plan: item.plan, rawText: visibleText(result) })
        }
      }

      const sections = []
      for (let index = 0; index < requests.length; index += 1) {
        const request = requests[index]
        const result = mainOutcomes[index]
        const errors = []
        let body = null
        if (result.isError === true) {
          errors.push(errorSummary(`[${index + 1}/${requests.length}]`, request.mode === 'read' ? 'read' : 'grep', result))
        } else {
          const rawText = visibleText(result)
          if (request.mode === 'read') {
            const { readStatus } = proofs[index]
            body = { kind: 'read', rawText, nativeVerified: readStatus !== null, intrinsicPartial: readStatus === 'capped' }
          } else {
            const contextBlocks = contextEntries.get(index).map(renderContextBlock)
            const intrinsicPartial = proofs[index].spill !== null
            const fullText = `${rawText}${contextBlocks.length > 0 ? '\n\n' : ''}${contextBlocks.map(block => block.text).join('\n\n')}`
            body = {
              kind: 'search',
              rawText,
              mainLayout: proofs[index].proof?.layout ?? proofs[index].spill?.layout ?? null,
              hostSpill: proofs[index].spill,
              contextBlocks,
              intrinsicPartial,
              fullBytes: bytes(fullText),
            }
          }
          errors.push(...supplementalErrors.get(index))
        }
        const warnings = warningLists[index]
        sections.push({
          base: [headerLine(request, index, requests.length), ...errors, ...warnings].join('\n'),
          body,
          hasOmissions: warnings.length > 0 || supplementalErrors.get(index).length > 0,
          errors,
          warnings,
        })
      }

      const bodyIndexes = []
      for (let index = 0; index < sections.length; index += 1) {
        if (sections[index].body !== null) bodyIndexes.push(index)
      }
      const reservedReserved = bytes(partialHeaderText) + 2 + 2 * (sections.length - 1)
      let mandatory = reservedReserved
      for (const section of sections) {
        mandatory += bytes(section.base)
        if (section.body !== null) mandatory += 1
      }
      const budgets = new Map()
      let available = maxOutputBytes - mandatory
      const minimums = new Map(bodyIndexes.map(index => {
        const body = sections[index].body
        if (!reserveMainFull) return [index, minimumBodyBytes(body)]
        const contextNote = body.kind === 'search' && body.contextBlocks.length > 0
          ? 2 + bytes(CONTEXT_OMISSION_NOTE)
          : 0
        return [index, bytes(body.rawText) + contextNote]
      }))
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

      const baselineOmissions = sections.some(section => section.hasOmissions || (
        section.body !== null && (section.body.intrinsicPartial
          || (section.body.kind === 'search' && section.body.contextBlocks.some(block => !block.complete)))
      ))
      let hasOmissions = baselineOmissions
      let budgetTruncated = false
      const renderedSections = []
      const fullSections = []
      for (let index = 0; index < sections.length; index += 1) {
        const section = sections[index]
        if (section.body === null) {
          renderedSections.push(section.base)
          fullSections.push(section.base)
          continue
        }
        const fullBody = fullBodyText(section.body)
        const budget = budgets.get(index) ?? 0
        if (bytes(fullBody) > budget) budgetTruncated = true
        const rendered = section.body.kind === 'read'
          ? renderRead(section.body, budget)
          : renderSearch(section.body, budget)
        if (rendered.partial) hasOmissions = true
        renderedSections.push(rendered.text === '' ? section.base : `${section.base}\n${rendered.text}`)
        fullSections.push(fullBody === '' ? section.base : `${section.base}\n${fullBody}`)
      }
      if (budgetTruncated) hasOmissions = true
      const header = hasOmissions ? partialHeaderText : COMPLETE_HEADER
      let output = [header, ...renderedSections].join('\n\n')
      const compactOutput = limit => {
        const share = Math.floor((limit - reservedReserved) / sections.length)
        const compactSections = sections.map((section, index) => {
          const full = fullSections[index]
          if (bytes(full) <= share) return full
          const rendered = renderedSections[index]
          if (rendered !== section.base && bytes(rendered) <= share) return rendered
          const result = mainOutcomes[index]
          const label = `[${index + 1}/${requests.length}] ${requests[index].mode}`
          const status = result.isError === true ? `ERROR code=${JSON.stringify(safeField(errorCode(result), 'unknown'))}`
            : section.errors.length > 0 ? 'context error; result omitted'
            : unverified[index] ? 'unverified result omitted' : 'result omitted'
          const title = section.base.split('\n', 1)[0]
          const titled = `${title}\n${status}`
          const prefix = bytes(titled) <= share ? titled : clipText(`${label} ${status}`, share, '')
          const detail = section.errors[0] ?? section.warnings[0]
          const room = share - bytes(prefix) - 1
          return detail === undefined || room <= 3 ? prefix : `${prefix}\n${clipText(detail, room)}`
        })
        return [partialHeaderText, ...compactSections].join('\n\n')
      }
      if (bytes(output) > maxOutputBytes) {
        hasOmissions = true
        budgetTruncated = true
        output = compactOutput(maxOutputBytes)
      }
      if (options.spill && budgetTruncated) {
        const fullText = [baselineOmissions ? partialHeaderText : COMPLETE_HEADER, ...fullSections].join('\n\n')
        const ref = await saveSpill(exec, getSpillStore, fullText)
        if (ref !== null) output = attachSpillNotice(output, ref, maxOutputBytes, requests.length > 1 ? compactOutput : undefined)
      }
      const errorCount = mainOutcomes.filter(result => isRecord(result) && result.isError === true).length
      const unverifiedCount = unverified.filter(Boolean).length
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
