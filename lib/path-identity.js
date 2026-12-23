// Path identity for scope comparisons.
//
// Comparisons use two layers:
//   1. A lexical absolute path in a platform style (win32 / posix), used for
//      relative-path resolution, traversal removal, and case folding on
//      Windows-style keys.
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
const WINDOWS_UNC = /^\\\\/
const MISSING_PATH_CODES = new Set(['ENOENT', 'ENOTDIR'])

function makeAbsolute(raw, style) {
  let resolved
  if (style === 'win32') {
    resolved = win32.resolve(raw.replaceAll('/', '\\')).toLowerCase()
  } else {
    resolved = posix.resolve(raw)
  }
  return { style, path: resolved, key: `${style}:${resolved}` }
}

/** Parse an absolute cwd (Windows drive/UNC or POSIX); relative/ambiguous cwd is rejected. */
export function makeCwd(raw) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text.length === 0 || text.includes('\0')) return undefined
  if (WINDOWS_DRIVE_ABSOLUTE.test(text) || WINDOWS_UNC.test(text)) return makeAbsolute(text, 'win32')
  if (WINDOWS_ABSOLUTE.test(text)) return undefined
  if (text.startsWith('/')) return makeAbsolute(text, 'posix')
  return undefined
}

/**
 * Resolve one tool/scope path lexically into { style, path, key }.
 * Returns undefined for ambiguous or unresolvable input.
 */
export function canonicalPath(raw, cwd) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text.length === 0 || text.includes('\0')) return undefined
  if (WINDOWS_DRIVE_ABSOLUTE.test(text) || WINDOWS_UNC.test(text)) return makeAbsolute(text, 'win32')
  if (WINDOWS_ABSOLUTE.test(text)) return undefined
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
    const lexical = canonicalPath(raw, cwd)
    if (lexical === undefined) return undefined
    if (lexical.style !== hostStyle) return lexical
    return resolveHostPath(lexical, operations)
  }

  return { resolve, canonicalPath }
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
