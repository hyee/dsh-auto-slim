// Path identity for scope comparisons.
//
// Comparisons use two layers:
//   1. A lexical absolute path in a platform style (win32 / posix), used for
//      relative-path resolution, traversal removal, and case folding on
//      Windows-style keys. A win32 result keeps the normalized spelling and
//      casing in `path` for filesystem access; only `key` is case-folded
//      and is the identity used for scope comparisons and display.
//   2. A physical identity for paths on the host platform: the path is
//      resolved with realpath, following junctions and symlinks. When the
//      target does not exist yet, the nearest existing ancestor is resolved
//      and the remaining lexical segments are appended.
//
// Paths whose style does not match the host platform (for example a Windows
// path on POSIX) cannot be probed against this filesystem; they keep their
// lexical identity so cross-platform unit fixtures remain deterministic.
// If the host path's identity cannot be confirmed (missing drive root,
// dangling link, link loop, permission failure, non-directory ancestor), the
// resolver returns undefined and callers must deny instead of guessing.

import { lstatSync, realpathSync, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'

const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/
const WINDOWS_ABSOLUTE = /^[A-Za-z]:/
const WINDOWS_UNC_ROOT = /^\\\\[^\\]+\\[^\\]+/
const MISSING_PATH_CODES = new Set(['ENOENT', 'ENOTDIR'])

// A Windows network root needs both a server and a share. win32.resolve()
// silently falls back to the process current drive for incomplete roots such
// as \\server, so validate the normalized result instead of trusting only
// the leading separators. Either separator spelling is accepted; the caller
// decides when a forward-slash form is a UNC candidate (Windows only).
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

/**
 * Parse an absolute cwd (Windows drive/UNC or POSIX); relative/ambiguous cwd
 * is rejected. Optional `platform` lets callers and tests evaluate the
 * Windows-only forward-slash UNC spelling; it defaults to the host platform.
 */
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

/**
 * Resolve one tool/scope path lexically into { style, path, key }.
 * Returns undefined for ambiguous or unresolvable input.
 *
 * `platform` defaults to the host platform. A forward-slash UNC root is a
 * win32 path only in a Windows context: on Windows itself, or when the cwd is
 * already win32. Otherwise POSIX treats `//name` as a POSIX path.
 */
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
      // The entry exists (for example a dangling link) but its target cannot
      // be resolved: treating it as a new child of its lexical parent would
      // let a link redirect writes outside the registered scope.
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

/**
 * Build a resolver. The optional operations are intended for tests and for
 * platforms whose filesystem primitives need to be injected.
 */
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

/**
 * Resolve a path for scope storage or a guard target. Returns
 * { style, path, key } using the host's physical identity, or undefined when
 * the identity cannot be confirmed.
 */
export function resolvePhysicalPath(raw, cwd) {
  return hostResolver.resolve(raw, cwd)
}
