
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'

const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/
const WINDOWS_ABSOLUTE = /^[A-Za-z]:/
const WINDOWS_UNC_ROOT = /^\\\\[^\\]+\\[^\\]+/
const MISSING_PATH_CODES = new Set(['ENOENT', 'ENOTDIR'])

function isWindowsUnc(text) {
  if (!/^[\\/]{2}/.test(text)) return false
  return WINDOWS_UNC_ROOT.test(win32.resolve(text.replaceAll('/', '\\')))
}

function makeAbsolute(raw, style) {
  let path
  if (style === 'win32') {
    path = win32.resolve(raw.replaceAll('/', '\\'))
  } else {
    path = posix.resolve(raw)
  }
  const identity = style === 'win32' ? path.toLowerCase() : path
  return { style, path, key: `${style}:${identity}` }
}

export function makeCwd(raw, platform = process.platform) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text.length === 0 || text.includes('\0')) return undefined
  if (WINDOWS_DRIVE_ABSOLUTE.test(text)) return makeAbsolute(text, 'win32')
  if (WINDOWS_ABSOLUTE.test(text)) return undefined
  if (text.startsWith('\\\\')) {
    return isWindowsUnc(text) ? makeAbsolute(text, 'win32') : undefined
  }
  if (text.startsWith('//') && platform === 'win32') {
    return isWindowsUnc(text) ? makeAbsolute(text, 'win32') : undefined
  }
  if (text.startsWith('/')) return makeAbsolute(text, 'posix')
  return undefined
}

export function canonicalPath(raw, cwd, platform = process.platform) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text.length === 0 || text.includes('\0')) return undefined
  if (WINDOWS_DRIVE_ABSOLUTE.test(text)) return makeAbsolute(text, 'win32')
  if (WINDOWS_ABSOLUTE.test(text)) return undefined
  if (text.startsWith('\\\\')) {
    return isWindowsUnc(text) ? makeAbsolute(text, 'win32') : undefined
  }
  if (text.startsWith('//') && (platform === 'win32' || cwd?.style === 'win32')) {
    return isWindowsUnc(text) ? makeAbsolute(text, 'win32') : undefined
  }
  if (text.startsWith('/')) {
    if (cwd === undefined) return undefined
    if (cwd.style === 'win32') return makeAbsolute(win32.resolve(cwd.path, text), 'win32')
    return makeAbsolute(text, 'posix')
  }
  if (text.startsWith('\\')) {
    if (cwd === undefined || cwd.style !== 'win32') return undefined
    return makeAbsolute(win32.resolve(cwd.path, text), 'win32')
  }
  if (cwd === undefined) return undefined
  if (cwd.style === 'win32') return makeAbsolute(win32.resolve(cwd.path, text), 'win32')
  return makeAbsolute(posix.resolve(cwd.path, text), 'posix')
}

export function keyParts(key) {
  const separator = key.indexOf(':')
  return { style: key.slice(0, separator), path: key.slice(separator + 1) }
}

export function isSameOrDescendant(childKey, parentKey) {
  const child = keyParts(childKey)
  const parent = keyParts(parentKey)
  if (child.style !== parent.style) return false
  if (child.path === parent.path) return true
  const separator = child.style === 'win32' ? '\\' : '/'
  const prefix = parent.path.endsWith(separator) ? parent.path : parent.path + separator
  return child.path.startsWith(prefix)
}

export function overlaps(leftKey, rightKey) {
  return isSameOrDescendant(leftKey, rightKey) || isSameOrDescendant(rightKey, leftKey)
}

export function displayPath(key) {
  const separator = key.indexOf(':')
  return key.slice(separator + 1)
}

function defaultRealpath(path) {
  return realpathSync.native(path)
}

function defaultLstat(path) {
  return lstatSync(path)
}

function defaultStat(path) {
  return statSync(path)
}

function resolveHostPath(lexical, operations) {
  const pathApi = lexical.style === 'win32' ? win32 : posix
  let current = lexical.path
  const missingTail = []

  for (;;) {
    let real
    try {
      real = operations.realpath(current)
    } catch (error) {
      if (!MISSING_PATH_CODES.has(error?.code)) return undefined
      try {
        operations.lstat(current)
      } catch (statError) {
        if (!MISSING_PATH_CODES.has(statError?.code)) return undefined
        const parent = pathApi.dirname(current)
        if (parent === current) return undefined
        missingTail.push(pathApi.basename(current))
        current = parent
        continue
      }
      return undefined
    }

    if (missingTail.length > 0) {
      let anchor
      try {
        anchor = operations.stat(current)
      } catch {
        return undefined
      }
      if (typeof anchor?.isDirectory !== 'function' || !anchor.isDirectory()) return undefined
    }

    let joined = real
    for (const segment of missingTail.reverse()) joined = pathApi.join(joined, segment)
    return makeAbsolute(joined, lexical.style)
  }
}

export function createPathResolver({
  platform = process.platform,
  realpath = defaultRealpath,
  lstat = defaultLstat,
  stat = defaultStat,
} = {}) {
  const hostStyle = platform === 'win32' ? 'win32' : 'posix'
  const operations = { realpath, lstat, stat }

  function resolve(raw, cwd) {
    const lexical = canonicalPath(raw, cwd, platform)
    if (lexical === undefined) return undefined
    if (lexical.style !== hostStyle) return lexical
    return resolveHostPath(lexical, operations)
  }

  return {
    resolve,
    canonicalPath: (raw, cwd) => canonicalPath(raw, cwd, platform),
  }
}

const hostResolver = createPathResolver()

export function resolvePhysicalPath(raw, cwd) {
  return hostResolver.resolve(raw, cwd)
}
