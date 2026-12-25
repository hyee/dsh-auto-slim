/**
 * Pure backend read-only worktree query for dsh-auto-slim.
 *
 * The tool is deliberately a query, not a shell or a generic Git runner. It
 * accepts only optional literal relative workspace paths (at most 16) and runs
 * a fixed, non-configurable set of Git commands under the host's read-only
 * confinement:
 *   - git rev-parse --is-inside-work-tree
 *   - git diff --cached --name-status -z --no-ext-diff --no-textconv
 *       --no-renames --ignore-submodules=all --relative -- [paths]
 *   - git ls-files --others --exclude-standard --directory -z -- [paths]
 *
 * Git status, diff-files, ls-files --modified and repository-controlled clean
 * filters are never used. Racy-index paths can invoke repository-configured
 * filters, so unstaged content is never inferred from those commands. The
 * optional hash-object/raw comparison is intentionally not performed here:
 * every result reports unstaged as { status: 'not_checked', reason } and
 * clean is never asserted as true.
 *
 * Confinement is mandatory. The helper resolves git through the host
 * subprocess service, resolves the session's read-only sandbox policy, asks
 * the host sandbox to confine the exact argv and only spawns a managed child
 * when the provider proves full enforcement. Unsupported, denied, partial
 * (including the Windows ACL provider's always-partial report), timed-out or
 * cancelled work fails closed with no retry and no unconfined fallback. Raw
 * stderr, exception messages, file contents and unverified absolute paths are
 * never copied into the structured result.
 *
 * Result shape (JSON-serializable, all paths relative except verified cwd):
 *   {
 *     tool: 'slim_auto_workspace_status',
 *     scope: 'worktree',
 *     cwd: string | null,            // top-level verified LOCAL session cwd
 *     cwdReason?: string,            // fixed enum when cwd is null
 *     paths: {
 *       requested: string[],         // validated literal input paths
 *       forwarded: string[],         // physically verified contained paths
 *       excluded: [{ path, reason }] // never forwarded to Git
 *     },
 *     occupancy: {                   // trusted host fs metadata, no content
 *       status: 'ok' | 'partial' | 'unavailable',
 *       reason?: string,
 *       entries: [{
 *         path, status: 'present' | 'absent' | 'outside_workspace'
 *                     | 'unavailable' | 'error',
 *         exists: boolean | null, type?, size?, mtimeMs?, reason?
 *       }]
 *     },
 *     git: {
 *       status: 'ok' | 'incomplete' | 'git-unavailable' | 'not_repository',
 *       reason?: string, enforcement?: 'full' | 'partial',
 *       pathScope: 'worktree' | 'requested' | 'none',
 *       staged: { status: 'ok' | 'truncated' | 'unavailable',
 *                 entries: [{ status, path }], truncated, reason? },
 *       untracked: { status: 'ok' | 'truncated' | 'unavailable',
 *                    paths: string[], truncated, reason? },
 *       unstaged: { status: 'not_checked', reason },
 *       clean: false | null,         // never true while unstaged is unchecked
 *       truncated: boolean
 *     }
 *   }
 *
 * The verified cwd is returned independently of Git availability, and trusted
 * host filesystem metadata is collected before any subprocess work so callers
 * can still inspect explicitly requested paths on hosts where Git is
 * unavailable (notably the partial Windows ACL confinement).
 */

import { makeCwd } from './path-identity.js'

/** Tool name reserved for the worktree-only read-only query. */
export const WORKSPACE_STATUS_TOOL_NAME = 'slim_auto_workspace_status'

/** Maximum number of requested literal relative paths accepted per call. */
export const WORKSPACE_STATUS_MAX_PATHS = 16

/** Maximum total Git subprocess budget in milliseconds. */
export const WORKSPACE_STATUS_DEADLINE_MS = 5000

const MAX_PATH_CHARS = 4096
const MAX_GIT_OUTPUT_BYTES = 64 * 1024
const MAX_GIT_STDERR_BYTES = 8 * 1024
const MAX_GIT_ENTRIES = 2048
const GIT_SPAWN_GRACE_MS = 250
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/
const GLOB_CHARS = /[*?\[\]]/
const GIT_STATUS_LETTERS = new Set(['A', 'D', 'M', 'T', 'U', 'X', 'B'])
const REPORTED_TYPES = new Set(['file', 'directory', 'symlink', 'other'])

const UNSTAGED_NOT_CHECKED = Object.freeze({
  status: 'not_checked',
  reason: 'racy-index-clean-filter-risk',
})

/** Sanitized argument validation error; never embeds caller-supplied text. */
export class WorkspaceStatusInputError extends Error {
  constructor(message) {
    super('workspace_status: ' + message)
    this.name = 'WorkspaceStatusInputError'
    this.code = 'INVALID_ARGUMENT'
    this.field = 'paths'
  }
}

function pathError(index, detail) {
  return new WorkspaceStatusInputError(
    'paths[' + index + '] ' + detail,
  )
}

function validatePathEntry(raw, index) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw pathError(index, 'must be a non-empty literal relative workspace path.')
  }
  if (raw.length > MAX_PATH_CHARS) {
    throw pathError(index, 'is longer than the allowed literal path bound.')
  }
  if (raw !== raw.trim()) {
    throw pathError(index, 'must not have surrounding whitespace.')
  }
  if (CONTROL_CHARS.test(raw)) {
    throw pathError(index, 'must not contain NUL or control characters.')
  }
  if (raw.includes('\\') || raw.includes(':') || raw.startsWith('/') || raw.startsWith('-')) {
    throw pathError(index, 'must be a literal relative path; UNC, absolute, drive, stream, pathspec-magic and flag-like forms are refused.')
  }
  if (GLOB_CHARS.test(raw) || raw.includes('@{')) {
    throw pathError(index, 'must not contain glob or Git revision-alias syntax.')
  }
  const segments = raw.split('/')
  if (raw.endsWith('/')) segments.pop()
  if (segments.length === 0) {
    throw pathError(index, 'must name a relative path inside the workspace.')
  }
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw pathError(index, 'must not contain empty, current-directory or parent-traversal segments.')
    }
  }
  return raw
}

function validatePathList(paths) {
  if (paths === undefined) return []
  let isArray = false
  let length = 0
  try {
    isArray = Array.isArray(paths)
    if (isArray) length = paths.length
  } catch {
    isArray = false
  }
  if (!isArray) {
    throw new WorkspaceStatusInputError('paths must be an array of at most ' + WORKSPACE_STATUS_MAX_PATHS + ' literal relative workspace paths.')
  }
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0) {
    throw new WorkspaceStatusInputError('paths could not be read.')
  }
  if (length > WORKSPACE_STATUS_MAX_PATHS) {
    throw new WorkspaceStatusInputError('paths must contain at most ' + WORKSPACE_STATUS_MAX_PATHS + ' entries.')
  }
  const out = []
  for (let index = 0; index < length; index += 1) {
    let raw
    try {
      raw = paths[index]
    } catch {
      throw pathError(index, 'could not be read.')
    }
    out.push(validatePathEntry(raw, index))
  }
  return out
}

/**
 * Validate model-supplied arguments for the worktree query.
 * @param args - optional object carrying only an optional paths array.
 * @returns the validated literal relative paths (never the raw arguments object).
 * @throws {WorkspaceStatusInputError} with a fixed sanitized message.
 */
export function validateWorkspaceStatusArgs(args) {
  if (args === undefined) return []
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new WorkspaceStatusInputError('arguments must be an object with only an optional paths array.')
  }
  let keys
  try {
    keys = Object.keys(args)
  } catch {
    throw new WorkspaceStatusInputError('arguments could not be read.')
  }
  for (const key of keys) {
    if (key !== 'paths') {
      throw new WorkspaceStatusInputError('only the optional paths array is accepted; commands, cwd, host, shell and other options are refused.')
    }
  }
  let paths
  try {
    paths = args.paths
  } catch {
    throw new WorkspaceStatusInputError('arguments could not be read.')
  }
  return validatePathList(paths)
}

function findService(agent, ctx, name) {
  const owners = []
  try {
    const agentCtx = agent !== null && typeof agent === 'object' ? agent.ctx : undefined
    if (agentCtx !== undefined && agentCtx !== null) owners.push(agentCtx)
  } catch {
    return { present: true, service: undefined }
  }
  if (ctx !== undefined && ctx !== null) owners.push(ctx)
  for (const owner of owners) {
    try {
      const direct = owner[name]
      if (direct !== undefined && direct !== null) return { present: true, service: direct }
    } catch {
      // Fall through to the Cordis-style getter.
    }
    try {
      if (typeof owner.get === 'function') {
        const viaGet = owner.get(name)
        if (viaGet !== undefined && viaGet !== null) return { present: true, service: viaGet }
      }
    } catch {
      return { present: true, service: undefined }
    }
  }
  return { present: false, service: undefined }
}

function sessionOf(agent, exec) {
  let candidate = agent
  if (candidate === undefined || candidate === null) {
    try {
      candidate = exec?.agent
    } catch {
      candidate = undefined
    }
  }
  try {
    const session = candidate?.session
    return session !== null && typeof session === 'object' ? session : undefined
  } catch {
    return undefined
  }
}

function callerSignalOf(exec) {
  try {
    const signal = exec?.signal
    if (signal !== undefined && signal !== null && typeof signal === 'object'
      && typeof signal.aborted === 'boolean' && typeof signal.addEventListener === 'function') {
      return signal
    }
  } catch {
    // An unreadable signal is treated as absent; the internal deadline still applies.
  }
  return undefined
}

function validateCwd(raw, invalidReason) {
  if (typeof raw !== 'string' || raw.length === 0 || raw !== raw.trim() || CONTROL_CHARS.test(raw)) {
    return { cwd: null, cwdInfo: undefined, reason: invalidReason }
  }
  const made = makeCwd(raw)
  if (made === undefined) return { cwd: null, cwdInfo: undefined, reason: invalidReason }
  return { cwd: made.path, cwdInfo: made }
}

function resolveSessionScope(ctx, agent, exec) {
  if (exec !== undefined && exec !== null) {
    try {
      const host = exec.host
      if (host !== undefined && host !== null) return { cwd: null, reason: 'remote-host' }
      const parent = exec.parent
      if (parent !== undefined && parent !== null && parent.host !== undefined && parent.host !== null) {
        return { cwd: null, reason: 'remote-host' }
      }
    } catch {
      return { cwd: null, reason: 'remote-host' }
    }
  }
  const session = sessionOf(agent, exec)
  if (session === undefined) return { cwd: null, reason: 'session-unavailable', session: undefined }

  const wdLookup = findService(agent, ctx, 'workingDirectory')
  if (wdLookup.present) {
    const service = wdLookup.service
    if (service === undefined || typeof service.get !== 'function') {
      return { cwd: null, reason: 'working-directory-unavailable', session }
    }
    if (typeof service.host === 'function') {
      let host
      try {
        host = service.host(session)
      } catch {
        return { cwd: null, reason: 'working-directory-unavailable', session }
      }
      if (host !== undefined && host !== null) return { cwd: null, reason: 'remote-projection', session }
    }
    let raw
    try {
      raw = service.get(session)
    } catch {
      return { cwd: null, reason: 'working-directory-unavailable', session }
    }
    const checked = validateCwd(raw, 'working-directory-invalid')
    return { ...checked, session }
  }

  let header
  try {
    header = session.header
  } catch {
    return { cwd: null, reason: 'cwd-unavailable', session }
  }
  if (header === undefined || header === null || typeof header !== 'object') {
    return { cwd: null, reason: 'cwd-unavailable', session }
  }
  let raw
  try {
    raw = header.cwd
  } catch {
    return { cwd: null, reason: 'cwd-unavailable', session }
  }
  if (raw === undefined) return { cwd: null, reason: 'cwd-unavailable', session }
  const checked = validateCwd(raw, 'cwd-invalid')
  return { ...checked, session }
}

function reasonFromFsError(error, signal) {
  if (signal?.aborted === true) return 'cancelled'
  let code
  try {
    code = error?.code
  } catch {
    code = undefined
  }
  if (code === 'FS_PERMISSION_DENIED') return 'permission-denied'
  if (code === 'FS_NOT_FOUND') return 'not-found'
  if (code === 'FS_ABORTED') return 'cancelled'
  if (code === 'FS_TOO_LARGE') return 'too-large'
  return 'fs-error'
}

function metadataMtimeMs(info) {
  // Only trusted host filesystem metadata is reported. A numeric mtime is
  // included when the host provider supplies it; the helper never performs a
  // direct node:fs probe that could bypass the provider's path identity.
  return typeof info?.mtimeMs === 'number' && Number.isFinite(info.mtimeMs) ? info.mtimeMs : undefined
}

async function inspectOccupancy(ctx, agent, exec, scope, requested) {
  const signal = callerSignalOf(exec)
  if (scope.cwd === null || scope.cwdInfo === undefined) {
    return {
      status: 'unavailable',
      reason: scope.reason ?? 'cwd-unavailable',
      entries: requested.map(path => ({ path, status: 'unavailable', exists: null, reason: 'cwd-unverified' })),
    }
  }
  if (requested.length === 0) return { status: 'ok', entries: [] }

  const fsService = findService(agent, ctx, 'fs').service
  if (fsService === undefined || fsService === null
    || typeof fsService.resolve !== 'function'
    || typeof fsService.contains !== 'function'
    || typeof fsService.lstat !== 'function') {
    return {
      status: 'unavailable',
      reason: 'fs-unavailable',
      entries: requested.map(path => ({ path, status: 'unavailable', exists: null, reason: 'fs-unavailable' })),
    }
  }

  let rootTarget
  try {
    rootTarget = await fsService.resolve('.', signal === undefined ? { cwd: scope.cwd } : { cwd: scope.cwd, signal })
  } catch (error) {
    const reason = signal?.aborted === true ? 'cancelled' : reasonFromFsError(error, signal)
    return {
      status: 'unavailable',
      reason,
      entries: requested.map(path => ({ path, status: 'unavailable', exists: null, reason })),
    }
  }

  const entries = []
  for (const relativePath of requested) {
    if (signal?.aborted === true) {
      entries.push({ path: relativePath, status: 'unavailable', exists: null, reason: 'cancelled' })
      continue
    }
    try {
      const target = await fsService.resolve(
        relativePath,
        signal === undefined ? { cwd: scope.cwd } : { cwd: scope.cwd, signal },
      )
      let contained = false
      try {
        contained = await fsService.contains(rootTarget, target) === true
      } catch {
        contained = false
      }
      if (!contained) {
        entries.push({ path: relativePath, status: 'outside_workspace', exists: null })
        continue
      }
      const info = await fsService.lstat(relativePath, { cwd: scope.cwd }, signal)
      if (info === undefined || info === null) {
        entries.push({ path: relativePath, status: 'absent', exists: false })
        continue
      }
      if (typeof info !== 'object' || !REPORTED_TYPES.has(info.type)) {
        entries.push({ path: relativePath, status: 'error', exists: null, reason: 'unexpected-metadata' })
        continue
      }
      const entry = { path: relativePath, status: 'present', exists: true, type: info.type }
      if (typeof info.size === 'number' && Number.isFinite(info.size) && info.size >= 0) entry.size = info.size
      const mtimeMs = metadataMtimeMs(info)
      if (mtimeMs !== undefined) entry.mtimeMs = mtimeMs
      entries.push(entry)
    } catch (error) {
      if (signal?.aborted === true) {
        entries.push({ path: relativePath, status: 'unavailable', exists: null, reason: 'cancelled' })
      } else {
        entries.push({ path: relativePath, status: 'error', exists: null, reason: reasonFromFsError(error, signal) })
      }
    }
  }

  const observed = entries.filter(entry => entry.status === 'present' || entry.status === 'absent').length
  if (observed === entries.length) return { status: 'ok', entries }
  if (observed > 0) return { status: 'partial', reason: 'some-paths-unverified', entries }
  const firstReason = entries.find(entry => typeof entry.reason === 'string')?.reason
  return { status: 'unavailable', reason: firstReason ?? 'paths-unverified', entries }
}

const GIT_GLOBAL_ARGS = Object.freeze([
  '--no-pager',
  '--literal-pathspecs',
  '--no-optional-locks',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'core.pager=cat',
  '-c', 'color.ui=false',
  '-c', 'color.diff=false',
  '-c', 'protocol.allow=never',
])

// Canonical tombstones for variables that can redirect repository discovery,
// index/object state, configuration, paging, external diff, or transport.
// Every ambient GIT_* key is also tombstoned dynamically in buildGitEnv().
const GIT_ENV_ALWAYS_UNDEFINED = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_EXTERNAL_DIFF',
  'GIT_DIFF_OPTS',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_FLUSH',
  'GIT_TRACE',
  'GIT_TRACE2',
  'GIT_TRACE2_EVENT',
  'GIT_TRACE2_PERF',
  'GIT_TRACE_PACKET',
  'GIT_TRACE_PERFORMANCE',
  'GIT_TRACE_SETUP',
  'GIT_TRACE_SHALLOW',
  'GIT_TRACE_CURL',
  'GIT_TRACE_CURL_NO_DATA',
  'GIT_REDIRECT_STDERR',
  'GIT_REDIRECT_STDOUT',
])

function buildGitEnv() {
  const env = {}
  let ambientKeys = []
  try {
    ambientKeys = Object.keys(process.env)
  } catch {
    ambientKeys = []
  }
  for (const key of ambientKeys) {
    if (key.toUpperCase().startsWith('GIT_')) env[key] = undefined
  }
  for (const key of GIT_ENV_ALWAYS_UNDEFINED) {
    if (!Object.hasOwn(env, key)) env[key] = undefined
  }
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null'
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: nullDevice,
    GIT_CONFIG_SYSTEM: nullDevice,
    GIT_CONFIG_COUNT: '0',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_PAGER: 'cat',
    LC_ALL: 'C',
    LANG: 'C',
  })
  return env
}

function normalizeDeadline(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return WORKSPACE_STATUS_DEADLINE_MS
  return Math.max(1, Math.min(WORKSPACE_STATUS_DEADLINE_MS, Math.floor(value)))
}

function createDeadline(exec, deadlineMs) {
  const controller = new AbortController()
  let abortReason
  let timer
  let callerSignal
  let onCallerAbort
  try {
    const candidate = exec?.signal
    if (candidate !== undefined && candidate !== null && typeof candidate === 'object'
      && typeof candidate.aborted === 'boolean' && typeof candidate.addEventListener === 'function') {
      callerSignal = candidate
    }
  } catch {
    callerSignal = undefined
  }
  if (callerSignal?.aborted === true) {
    abortReason = 'cancelled'
    controller.abort()
  }
  if (!controller.signal.aborted) {
    timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        abortReason = 'timeout'
        controller.abort()
      }
    }, deadlineMs)
    if (callerSignal !== undefined) {
      onCallerAbort = () => {
        if (!controller.signal.aborted) {
          abortReason = 'cancelled'
          controller.abort()
        }
      }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    }
  }
  return {
    signal: controller.signal,
    abortReason: () => abortReason ?? 'cancelled',
    cleanup() {
      if (timer !== undefined) clearTimeout(timer)
      if (callerSignal !== undefined && onCallerAbort !== undefined) {
        try {
          callerSignal.removeEventListener('abort', onCallerAbort)
        } catch {
          // Listener cleanup cannot change the already-settled query.
        }
      }
    },
  }
}

function awaitWithAbort(promise, signal) {
  return new Promise(resolve => {
    if (signal.aborted) {
      Promise.resolve(promise).then(() => {}, () => {})
      resolve({ aborted: true })
      return
    }
    let settled = false
    let onAbort
    const cleanup = () => {
      if (onAbort === undefined) return
      try {
        signal.removeEventListener('abort', onAbort)
      } catch {
        // Listener cleanup cannot change the already-settled query.
      }
    }
    const finish = result => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    onAbort = () => finish({ aborted: true })
    if (typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    Promise.resolve(promise).then(value => finish({ value }), error => finish({ error }))
  })
}

function classifySpawnFailure(error) {
  let code
  try {
    code = error?.code
  } catch {
    code = undefined
  }
  if (code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND' || code === 'SUBPROCESS_SPAWN_NOT_FOUND' || code === 'ENOENT') {
    return 'executable-unavailable'
  }
  return 'spawn-failed'
}

function readCollectedOutput(handle, stream) {
  try {
    const collected = handle.collected
    if (collected === undefined || collected === null) return { ok: false }
    const reader = collected[stream]
    if (reader === undefined || reader === null || typeof reader.readFrom !== 'function') return { ok: false }
    const read = reader.readFrom(0)
    if (read === undefined || read === null || typeof read.text !== 'string') return { ok: false }
    return {
      ok: true,
      text: read.text,
      lossy: read.lossy === true || read.truncated === true,
    }
  } catch {
    return { ok: false }
  }
}

function classifyConfinedFailure(exitCode, stderrText, confined) {
  const lowered = stderrText.toLowerCase()
  let denialSignatures = []
  let runnerFailureRules = []
  try {
    if (Array.isArray(confined.denialSignatures)) denialSignatures = confined.denialSignatures
    if (Array.isArray(confined.runnerFailureRules)) runnerFailureRules = confined.runnerFailureRules
  } catch {
    denialSignatures = []
    runnerFailureRules = []
  }
  for (const signature of denialSignatures) {
    if (typeof signature === 'string' && signature.trim().length > 0
      && lowered.includes(signature.toLowerCase())) {
      return 'sandbox-denied'
    }
  }
  for (const rule of runnerFailureRules) {
    if (rule === null || typeof rule !== 'object') continue
    let allowedExitCodes
    let fatalSignatures
    let informationalLines
    try {
      allowedExitCodes = rule.allowedExitCodes
      fatalSignatures = rule.fatalSignatures
      informationalLines = rule.informationalLines
    } catch {
      continue
    }
    if (Array.isArray(allowedExitCodes) && !allowedExitCodes.includes(exitCode)) continue
    if (!Array.isArray(fatalSignatures)) continue
    const informational = new Set(
      (Array.isArray(informationalLines) ? informationalLines : [])
        .filter(line => typeof line === 'string')
        .map(line => line.toLowerCase()),
    )
    const fatal = fatalSignatures
      .filter(signature => typeof signature === 'string' && signature.trim().length > 0)
      .map(signature => signature.toLowerCase())
    if (fatal.length === 0) continue
    for (const line of stderrText.split(/\r?\n/)) {
      const lowLine = line.toLowerCase()
      if (informational.has(lowLine)) continue
      if (fatal.some(signature => lowLine.includes(signature))) return 'sandbox-runner-failed'
    }
  }
  return undefined
}

async function executeGitCommand({
  subprocessService,
  sandboxService,
  executable,
  args,
  policy,
  cwd,
  env,
  signal,
  abortReason,
}) {
  if (signal.aborted) return { kind: 'aborted', reason: abortReason() }

  const fullArgv = [executable, ...GIT_GLOBAL_ARGS, ...args]
  let confineOutcome
  try {
    confineOutcome = await awaitWithAbort(Promise.resolve().then(() => sandboxService.confine(fullArgv, policy, signal)), signal)
  } catch {
    return { kind: 'failed', reason: 'sandbox-unavailable' }
  }
  if (confineOutcome.aborted === true || signal.aborted) return { kind: 'aborted', reason: abortReason() }
  if (confineOutcome.error !== undefined) return { kind: 'failed', reason: 'sandbox-unavailable' }
  const confined = confineOutcome.value

  let confinedArgv
  let confinementEnforcement
  let denialSignatures
  let runnerFailureRules
  try {
    if (confined === null || typeof confined !== 'object') {
      return { kind: 'failed', reason: 'sandbox-unavailable' }
    }
    confinementEnforcement = confined.enforcement
    confinedArgv = confined.argv
    denialSignatures = confined.denialSignatures
    runnerFailureRules = confined.runnerFailureRules
  } catch {
    return { kind: 'failed', reason: 'sandbox-unavailable' }
  }
  if (confinementEnforcement !== 'full') {
    const enforcement = confinementEnforcement === 'partial' ? 'partial' : undefined
    return {
      kind: 'failed',
      reason: enforcement === 'partial' ? 'sandbox-partial' : 'sandbox-unavailable',
      ...(enforcement === undefined ? {} : { enforcement }),
    }
  }
  if (!Array.isArray(confinedArgv) || confinedArgv.length < fullArgv.length
    || !confinedArgv.every(part => typeof part === 'string')
    || !fullArgv.every((part, index) => confinedArgv[confinedArgv.length - fullArgv.length + index] === part)) {
    return { kind: 'failed', reason: 'sandbox-unavailable', enforcement: 'full' }
  }

  const spec = {
    argv: [...confinedArgv],
    cwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: MAX_GIT_OUTPUT_BYTES },
      stderr: { maxBytes: MAX_GIT_STDERR_BYTES },
    },
    graceMs: GIT_SPAWN_GRACE_MS,
    signal,
    env,
  }

  let handle
  try {
    handle = subprocessService.spawn(spec)
  } catch (error) {
    if (signal.aborted) return { kind: 'aborted', reason: abortReason() }
    return { kind: 'failed', reason: classifySpawnFailure(error), enforcement: 'full' }
  }
  if (handle === null || handle === undefined || typeof handle !== 'object') {
    return { kind: 'failed', reason: 'spawn-failed', enforcement: 'full' }
  }

  let donePromise
  try {
    const done = handle.done
    if (done === undefined || done === null || typeof done.then !== 'function') {
      try {
        if (typeof handle.terminate === 'function') handle.terminate()
      } catch {
        // Termination is best effort for a malformed provider handle.
      }
      return { kind: 'failed', reason: 'spawn-failed', enforcement: 'full' }
    }
    donePromise = Promise.resolve(done).then(
      outcome => ({ kind: 'exit', outcome }),
      error => ({ kind: 'rejected', error }),
    )
  } catch {
    try {
      if (typeof handle.terminate === 'function') handle.terminate()
    } catch {
      // Termination is best effort for a malformed provider handle.
    }
    return { kind: 'failed', reason: 'spawn-failed', enforcement: 'full' }
  }

  let cleanupAbort
  const abortPromise = new Promise(resolve => {
    if (signal.aborted) {
      resolve({ kind: 'aborted' })
      return
    }
    const onAbort = () => resolve({ kind: 'aborted' })
    if (typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true })
      cleanupAbort = () => {
        try {
          signal.removeEventListener('abort', onAbort)
        } catch {
          // Listener cleanup cannot change the already-settled query.
        }
      }
    }
  })

  let raced
  try {
    raced = await Promise.race([donePromise, abortPromise])
  } finally {
    cleanupAbort?.()
  }
  if (raced.kind === 'aborted' || signal.aborted) {
    try {
      if (typeof handle.terminate === 'function') handle.terminate()
    } catch {
      // The provider's abort signal also starts termination.
    }
    return { kind: 'aborted', reason: abortReason() }
  }
  if (raced.kind === 'rejected') {
    return { kind: 'failed', reason: classifySpawnFailure(raced.error), enforcement: 'full' }
  }

  let exitCode
  try {
    exitCode = raced.outcome?.exitCode
  } catch {
    exitCode = undefined
  }
  if (typeof exitCode !== 'number' && exitCode !== null) {
    return { kind: 'failed', reason: 'spawn-failed', enforcement: 'full' }
  }
  const stdout = readCollectedOutput(handle, 'stdout')
  const stderr = readCollectedOutput(handle, 'stderr')
  if (!stdout.ok || !stderr.ok) {
    return { kind: 'failed', reason: 'output-unavailable', enforcement: 'full' }
  }
  if (exitCode === null) {
    return { kind: 'failed', reason: 'terminated', enforcement: 'full' }
  }
  if (exitCode !== 0) {
    const failure = classifyConfinedFailure(exitCode, stderr.text, {
      denialSignatures,
      runnerFailureRules,
    })
    if (failure !== undefined) return { kind: 'failed', reason: failure, enforcement: 'full' }
  }
  return {
    kind: 'exit',
    exitCode,
    stdoutText: stdout.text,
    stderrText: stderr.text,
    stdoutTruncated: stdout.lossy,
    enforcement: 'full',
  }
}

function isReportableRelativePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_CHARS) return false
  if (CONTROL_CHARS.test(path)) return false
  if (path.startsWith('/') || path.includes('\\') || /^[A-Za-z]:/.test(path)) return false
  const segments = path.split('/')
  if (path.endsWith('/')) segments.pop()
  if (segments.length === 0) return false
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') return false
  }
  return true
}

function unavailableSection(reason) {
  return { status: 'unavailable', entries: [], truncated: false, reason }
}

function unavailableUntracked(reason) {
  return { status: 'unavailable', paths: [], truncated: false, reason }
}

function parseStagedOutput(text) {
  if (typeof text !== 'string') return unavailableSection('unexpected-output')
  if (text.length === 0) return { status: 'ok', entries: [], truncated: false }
  if (!text.endsWith('\0')) return unavailableSection('unexpected-output')
  const tokens = text.split('\0')
  tokens.pop()
  const entries = []
  let truncated = false
  for (let index = 0; index < tokens.length; index += 2) {
    if (index + 1 >= tokens.length) return unavailableSection('unexpected-output')
    const status = tokens[index]
    const path = tokens[index + 1]
    if (!GIT_STATUS_LETTERS.has(status)) return unavailableSection('unexpected-output')
    if (!isReportableRelativePath(path)) return unavailableSection('unsafe-output')
    if (entries.length >= MAX_GIT_ENTRIES) {
      truncated = true
      break
    }
    entries.push({ status, path })
  }
  if (truncated) return { status: 'truncated', entries, truncated: true, reason: 'entry-limit' }
  return { status: 'ok', entries, truncated: false }
}

function parseUntrackedOutput(text) {
  if (typeof text !== 'string') return unavailableUntracked('unexpected-output')
  if (text.length === 0) return { status: 'ok', paths: [], truncated: false }
  if (!text.endsWith('\0')) return unavailableUntracked('unexpected-output')
  const tokens = text.split('\0')
  tokens.pop()
  const paths = []
  let truncated = false
  for (const token of tokens) {
    if (!isReportableRelativePath(token)) return unavailableUntracked('unsafe-output')
    if (paths.length >= MAX_GIT_ENTRIES) {
      truncated = true
      break
    }
    paths.push(token)
  }
  if (truncated) return { status: 'truncated', paths, truncated: true, reason: 'entry-limit' }
  return { status: 'ok', paths, truncated: false }
}

function unavailableGit(reason, pathScope, enforcement) {
  return {
    status: 'git-unavailable',
    reason,
    ...(enforcement === undefined ? {} : { enforcement }),
    pathScope,
    staged: unavailableSection(reason),
    untracked: unavailableUntracked(reason),
    unstaged: { ...UNSTAGED_NOT_CHECKED },
    clean: null,
    truncated: false,
  }
}

function notRepositoryGit(reason, pathScope, enforcement) {
  return {
    status: 'not_repository',
    reason,
    ...(enforcement === undefined ? {} : { enforcement }),
    pathScope,
    staged: unavailableSection('not-a-repository'),
    untracked: unavailableUntracked('not-a-repository'),
    unstaged: { ...UNSTAGED_NOT_CHECKED },
    clean: null,
    truncated: false,
  }
}

function incompleteGit(reason, pathScope) {
  return {
    status: 'incomplete',
    reason,
    pathScope,
    staged: unavailableSection(reason),
    untracked: unavailableUntracked(reason),
    unstaged: { ...UNSTAGED_NOT_CHECKED },
    clean: null,
    truncated: false,
  }
}

async function runGitInspection(ctx, agent, exec, scope, forwarded, requested, options) {
  const pathScope = requested.length === 0 ? 'worktree' : 'requested'

  const policyService = findService(agent, ctx, 'sandboxPolicy').service
  if (policyService === undefined || policyService === null || typeof policyService.resolve !== 'function') {
    return unavailableGit('policy-unavailable', pathScope)
  }
  let policy
  try {
    policy = policyService.resolve({ session: scope.session, mode: 'read-only' })
  } catch {
    return unavailableGit('policy-unavailable', pathScope)
  }
  if (policy === null || typeof policy !== 'object') return unavailableGit('policy-unavailable', pathScope)
  let policyRoot
  let policySessionId
  try {
    policyRoot = policy.workspaceRoot
    policySessionId = policy.sessionId
  } catch {
    return unavailableGit('policy-unavailable', pathScope)
  }
  const madePolicyRoot = typeof policyRoot === 'string' ? makeCwd(policyRoot) : undefined
  if (madePolicyRoot === undefined || scope.cwdInfo === undefined || madePolicyRoot.key !== scope.cwdInfo.key) {
    return unavailableGit('policy-root-mismatch', pathScope)
  }
  let sessionId
  if (typeof policySessionId === 'string' && policySessionId.length > 0) {
    sessionId = policySessionId
  } else {
    try {
      const id = scope.session?.id
      if (typeof id === 'string' && id.length > 0) sessionId = id
    } catch {
      sessionId = undefined
    }
  }
  const readOnlyPolicy = Object.freeze({
    mode: 'read-only',
    workspaceRoot: policyRoot,
    ...(sessionId === undefined ? {} : { sessionId }),
  })

  const sandboxService = findService(agent, ctx, 'sandbox').service
  if (sandboxService === undefined || sandboxService === null || typeof sandboxService.confine !== 'function') {
    return unavailableGit('sandbox-unavailable', pathScope)
  }
  const subprocessService = findService(agent, ctx, 'subprocess').service
  if (subprocessService === undefined || subprocessService === null
    || typeof subprocessService.resolveExecutable !== 'function'
    || typeof subprocessService.spawn !== 'function') {
    return unavailableGit('subprocess-unavailable', pathScope)
  }

  const deadline = createDeadline(exec, normalizeDeadline(options?.deadlineMs))
  let enforcement
  try {
    if (deadline.signal.aborted) return unavailableGit(deadline.abortReason(), pathScope)

    if (deadline.signal.aborted) return unavailableGit(deadline.abortReason(), pathScope)
    let resolveOutcome
    try {
      resolveOutcome = await awaitWithAbort(
        Promise.resolve().then(() => subprocessService.resolveExecutable('git', undefined, deadline.signal)),
        deadline.signal,
      )
    } catch {
      return unavailableGit('executable-unavailable', pathScope)
    }
    if (resolveOutcome.aborted === true || deadline.signal.aborted) {
      return unavailableGit(deadline.abortReason(), pathScope)
    }
    if (resolveOutcome.error !== undefined) return unavailableGit('executable-unavailable', pathScope)
    const executable = resolveOutcome.value
    if (typeof executable !== 'string' || executable.length === 0 || executable !== executable.trim()
      || executable.includes('\0') || makeCwd(executable) === undefined) {
      return unavailableGit('executable-unavailable', pathScope)
    }

    const env = buildGitEnv()
    const run = args => executeGitCommand({
      subprocessService,
      sandboxService,
      executable,
      args,
      policy: readOnlyPolicy,
      cwd: scope.cwd,
      env,
      signal: deadline.signal,
      abortReason: deadline.abortReason,
    })

    const rev = await run(['rev-parse', '--is-inside-work-tree'])
    if (rev.enforcement !== undefined) enforcement = rev.enforcement
    if (rev.kind === 'aborted') return unavailableGit(rev.reason, pathScope, enforcement)
    if (rev.kind === 'failed') return unavailableGit(rev.reason, pathScope, rev.enforcement ?? enforcement)
    if (rev.exitCode !== 0) {
      if (typeof rev.stderrText === 'string' && rev.stderrText.toLowerCase().includes('not a git repository')) {
        return notRepositoryGit('not-a-repository', pathScope, enforcement)
      }
      return unavailableGit('rev-parse-failed', pathScope, enforcement)
    }
    if (rev.stdoutTruncated === true) return unavailableGit('output-truncated', pathScope, enforcement)
    const answer = rev.stdoutText.trim()
    if (answer === 'false') return notRepositoryGit('outside-worktree', pathScope, enforcement)
    if (answer !== 'true') return unavailableGit('unexpected-output', pathScope, enforcement)

    const diffArgs = [
      'diff', '--cached', '--name-status', '-z',
      '--no-ext-diff', '--no-textconv', '--no-renames',
      '--ignore-submodules=all', '--relative',
      '--', ...forwarded,
    ]
    const stagedResult = await run(diffArgs)
    if (stagedResult.enforcement !== undefined) enforcement = stagedResult.enforcement
    if (stagedResult.kind === 'aborted') return unavailableGit(stagedResult.reason, pathScope, enforcement)
    if (stagedResult.kind === 'failed') {
      return unavailableGit(stagedResult.reason, pathScope, stagedResult.enforcement ?? enforcement)
    }
    let staged
    if (stagedResult.exitCode !== 0) staged = unavailableSection('command-failed')
    else if (stagedResult.stdoutTruncated === true) {
      staged = { status: 'truncated', entries: [], truncated: true, reason: 'output-truncated' }
    } else staged = parseStagedOutput(stagedResult.stdoutText)

    const filesArgs = [
      'ls-files', '--others', '--exclude-standard', '--directory', '-z',
      '--', ...forwarded,
    ]
    const untrackedResult = await run(filesArgs)
    if (untrackedResult.enforcement !== undefined) enforcement = untrackedResult.enforcement
    if (untrackedResult.kind === 'aborted') return unavailableGit(untrackedResult.reason, pathScope, enforcement)
    if (untrackedResult.kind === 'failed') {
      return unavailableGit(untrackedResult.reason, pathScope, untrackedResult.enforcement ?? enforcement)
    }
    let untracked
    if (untrackedResult.exitCode !== 0) untracked = unavailableUntracked('command-failed')
    else if (untrackedResult.stdoutTruncated === true) {
      untracked = { status: 'truncated', paths: [], truncated: true, reason: 'output-truncated' }
    } else untracked = parseUntrackedOutput(untrackedResult.stdoutText)

    const incomplete = staged.status !== 'ok' || untracked.status !== 'ok'
    const observedChanges = staged.entries.length > 0 || untracked.paths.length > 0
    const truncated = staged.truncated === true || untracked.truncated === true
    return {
      status: incomplete ? 'incomplete' : 'ok',
      ...(incomplete ? { reason: 'partial-observation' } : {}),
      ...(enforcement === undefined ? {} : { enforcement }),
      pathScope,
      staged,
      untracked,
      unstaged: { ...UNSTAGED_NOT_CHECKED },
      clean: observedChanges ? false : null,
      truncated,
    }
  } finally {
    deadline.cleanup()
  }
}

/**
 * Inspect the local session's worktree read-only.
 * @param ctx - plugin/host context carrying the scoped host services.
 * @param agent - calling Agent whose session supplies the working directory.
 * @param exec - tool execution carrying cancellation and optional remote host target.
 * @param paths - validated literal relative workspace paths (default empty).
 * @param options - optional test/embedding override; deadlineMs is clamped to <= 5000.
 * @returns structured worktree and requested-path metadata; never file content or raw stderr.
 */
export async function inspectWorkspaceStatus(ctx, agent, exec, paths, options = undefined) {
  const validated = validatePathList(paths)
  const scope = resolveSessionScope(ctx, agent, exec)
  const occupancy = await inspectOccupancy(ctx, agent, exec, scope, validated)

  const forwarded = []
  const excluded = []
  const seen = new Set()
  for (const entry of occupancy.entries) {
    if (entry.status === 'present' || entry.status === 'absent') {
      if (!seen.has(entry.path)) {
        seen.add(entry.path)
        forwarded.push(entry.path)
      }
    } else {
      excluded.push({ path: entry.path, reason: entry.reason ?? entry.status })
    }
  }

  const emptyScope = validated.length === 0 ? 'worktree' : 'none'
  let git
  if (scope.cwd === null || scope.cwdInfo === undefined) {
    git = unavailableGit(scope.reason ?? 'cwd-unavailable', 'none')
  } else if (validated.length > 0 && forwarded.length === 0) {
    const reason = occupancy.reason === 'fs-unavailable' || occupancy.reason === 'cancelled'
      ? occupancy.reason
      : 'no-verified-workspace-paths'
    git = incompleteGit(reason, 'none')
  } else {
    try {
      git = await runGitInspection(ctx, agent, exec, scope, forwarded, validated, options ?? {})
    } catch {
      git = unavailableGit('internal-error', emptyScope)
    }
  }

  return {
    tool: WORKSPACE_STATUS_TOOL_NAME,
    scope: 'worktree',
    cwd: scope.cwd,
    ...(scope.cwd === null ? { cwdReason: scope.reason ?? 'cwd-unavailable' } : {}),
    paths: {
      requested: [...validated],
      forwarded,
      excluded,
    },
    occupancy,
    git,
  }
}
