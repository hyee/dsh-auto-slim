/**
 * Stage 2 isolated real rc.4 delegation-entry acceptance.
 *
 * Runs inside scripts/smoke-host.mjs' isolated child. It uses the real host
 * native root and the official PTC registry root, with a local in-memory model
 * adapter. It never calls a provider, the current GUI, or the deployment
 * profile. Fixture-only changes are confined to dedicated agents/scopes and
 * are restored before the probe returns.
 *
 * Coverage:
 *   - native + official-PTC normal explicit spawn: one request, one real
 *     subagent/start, exact host call-id correlation (inner id for PTC);
 *   - native slim_auto_delegate and its verified official-PTC inner binding: real
 *     model host schemas, trimmed/lowercased role and singleton string scope
 *     normalized into an actual child start, malformed/missing write scope and
 *     legacy control keys refused (no dispatch; structured field when the body
 *     entered), changed-prompt advisory, and explicit legacy intent spawn
 *     eliding only blank childId/replaceMessageId strings and [] pipeline;
 *   - native + PTC P2 historical blank childId / empty pipeline and missing
 *     explicit continue childId (same field/nextAction, no dispatch), then
 *     one minimal ordinary spawn; the PTC program has multiple inner calls and a
 *     caught host guard rejection while its outer run_code still succeeds;
 *   - PTC effective binding missing/conflict fixtures (only the official
 *     registry's binding resolution for one fixture agent is overridden);
 *   - a held declared ToolStep while per-session config removes the entry:
 *     old call rejected as UNKNOWN_TOOL, no replay, existing background task
 *     and progress snapshot unchanged;
 *   - a one-call gated wrapper around real subagents.startActivation shows
 *     P3 dispatch.requested/preflight before the real start and
 *     start-confirmed after it; no duplicate request/start;
 *   - real native and official-PTC model-facing slim_auto_workspace_status:
 *     the actual host schema/SDK expose only optional literal relative paths,
 *     real filesystem/app-layer occupancy metadata is returned (honest
 *     worktree unavailability is allowed), invalid extra keys and traversal
 *     are refused, and queries start no child; under aggressive delegation a
 *     status call is allowed before any handoff while a same-turn pwsh call
 *     stays blocked, an accepted background handoff becomes visible in
 *     occupancy, and the root-only entry is absent from the real child's
 *     model tool list.
 *
 * Every assertion uses host ids/events; PTC ids are compared by equality, not
 * parsed. Fixture overrides are reported in the result so coverage is not
 * overstated.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const HOST_VERSION = '0.3.0-rc.4'
const MOCK_PROVIDER = 'delegation-entry-probe'
const MODEL = 'delegation-entry-model'
const CREATE_TIMEOUT_MS = 15_000
const FLOW_TIMEOUT_MS = 45_000
const DELAYED_FLOW_TIMEOUT_MS = 30_000
const DISPOSE_TIMEOUT_MS = 8_000
const SETTLE_TIMEOUT_MS = 12_000
const GUARD_MESSAGE = 'delegation-entry probe: intentional host guard denied this fixture call'

function errorMessage(error) {
  return error !== null && typeof error === 'object' && typeof error.message === 'string'
    ? error.message
    : String(error)
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function withTimeout(promise, milliseconds, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' timed out after ' + milliseconds + ' ms')), milliseconds)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function waitFor(predicate, milliseconds, label) {
  const deadline = Date.now() + milliseconds
  for (;;) {
    let value
    try { value = await predicate() } catch { value = false }
    if (value) return true
    if (Date.now() >= deadline) throw new Error(label + ' timed out after ' + milliseconds + ' ms')
    await delay(10)
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => block !== null && typeof block === 'object' && typeof block.text === 'string' ? block.text : '').join('\n')
}

function measureJsonShape(value) {
  try {
    const text = JSON.stringify(value)
    let nodes = 0
    const walk = (item) => {
      nodes += 1
      if (Array.isArray(item)) {
        for (const child of item) walk(child)
      } else if (item !== null && typeof item === 'object') {
        for (const key of Object.keys(item)) walk(item[key])
      }
    }
    walk(value)
    return { bytes: new TextEncoder().encode(text).length, nodes }
  } catch {
    return { bytes: -1, nodes: -1 }
  }
}

function sessionEventText(event) {
  if (event === null || typeof event !== 'object') return ''
  const data = event.data ?? {}
  if (typeof data === 'string') return data
  if (data.message !== undefined) {
    const fromMessage = contentText(data.message?.content)
    if (fromMessage !== '') return fromMessage
  }
  if (data.content !== undefined) return contentText(data.content)
  return ''
}

function eventMessageId(event) {
  const data = event?.data ?? {}
  return data?.message?.toolCallId ?? data?.callId ?? null
}

function toolNamesOf(value) {
  return Array.isArray(value)
    ? value.map(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string' ? tool.name : '').filter(Boolean)
    : []
}

function* emitText(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function* emitToolCall(callId, name, args) {
  const serialized = JSON.stringify(args)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: serialized }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: serialized } }
  yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

function quote(text) {
  return JSON.stringify(text)
}

export async function probeDelegationEntry(ctx, hostRequire) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new TypeError('probeDelegationEntry: ctx must be a Cordis context exposing on()')
  }
  if (typeof hostRequire !== 'function' || typeof hostRequire.resolve !== 'function') {
    throw new TypeError('probeDelegationEntry: hostRequire must be a Node require() bound to the host')
  }

  const failures = []
  const scenarioResults = {}
  const expect = (condition, message) => {
    if (!condition) failures.push(message)
    return condition === true
  }

  const id = randomUUID()
  const observed = {
    events: [],
    evidence: [],
    starts: [],
    ends: [],
    results: [],
    changes: [],
    created: [],
  }
  const handlers = new Map()
  const childPrompts = new Map()
  const forbiddenChildMarkers = []
  const unexpectedChildCalls = []
  const mockCalls = []
  const childToolCalls = []
  const handles = []

  const teardown = []
  let disposed = false
  let shutdown

  function addTeardown(fn) {
    if (typeof fn === 'function') teardown.push(fn)
    return fn
  }

  function addHandler(sessionId, fn) {
    const handler = { calls: 0, records: [], fn }
    handlers.set(sessionId, handler)
    return handler
  }

  function addChildPrompt(marker, reply, gate) {
    childPrompts.set(marker, { reply: reply ?? ('DE_CHILD_DONE ' + marker), gate })
  }

  function sinceEvidence(index) {
    return observed.evidence.slice(index)
  }

  function evidenceFor(sessionId, callId, sinceIndex = 0) {
    const all = observed.evidence.slice(sinceIndex)
    return all.filter(record => {
      const sessionMatch = record.sessionId === undefined || record.sessionId === sessionId
      if (!sessionMatch) return false
      if (callId === undefined) return true
      return record.callId === callId || record.rootCallId === callId
    })
  }

  /** Scoped dynamic context name owned by the borrowing-plan notice helper. */
  const DELEGATION_CONTEXT_NAME = 'auto-slim:delegation-feedback'

  const FEEDBACK_MARKER = 'Auto Slim runtime feedback:'
  const NON_ENTRY_MARKER = 'That particular call did not enter the Auto Slim plugin and started no Auto Slim task.'
  const UNCLASSIFIED_MARKER = 'the cause is unclassified'
  const ADVISORY_MARKER = 'Auto Slim runtime advisory:'
  const ADVISORY_REPEAT_MARKER = 'returned the same deterministic invalid result 3 consecutive times'

  /** Whether model guidance recommends the independently verified slim_auto_delegate entry. */
  function verifiedSlimGuidanceSeen(prompt) {
    return typeof prompt === 'string'
      && /(?:verified[^\n]{0,100}\bslim_auto_delegate\b|\bslim_auto_delegate\b[^\n]{0,100}\bverified\b)/i.test(prompt)
  }

  function delegationContextFlagsFromMessages(messages) {
    let nonEmpty = false
    let sectionCount = 0
    let snapshotSeen = false
    let combined = ''
    if (Array.isArray(messages)) {
      for (const message of messages) {
        const source = message !== null && typeof message === 'object' ? message.source : undefined
        if (source?.kind !== 'runtime-context' || source?.form !== 'snapshot') continue
        snapshotSeen = true
        // Only the latest retained snapshot is current; older snapshots stay
        // in conversation history and must not keep a cleared notice alive.
        nonEmpty = false
        sectionCount = 0
        combined = ''
        if (!Array.isArray(source.sections)) continue
        for (const section of source.sections) {
          if (section === null || typeof section !== 'object' || section.name !== DELEGATION_CONTEXT_NAME) continue
          sectionCount += 1
          if (typeof section.text === 'string' && section.text.trim() !== '') {
            nonEmpty = true
            combined += section.text + '\n'
          }
        }
      }
    }
    return {
      snapshotSeen,
      sectionCount,
      nonEmpty,
      feedbackSeen: combined.includes(FEEDBACK_MARKER),
      nonEntrySeen: combined.includes(NON_ENTRY_MARKER),
      unclassifiedSeen: combined.includes(UNCLASSIFIED_MARKER),
      advisorySeen: combined.includes(ADVISORY_MARKER),
      advisoryRepeatSeen: combined.includes(ADVISORY_REPEAT_MARKER),
    }
  }

  /** Runtime-context snapshots observed for one session after an event cursor. */
  function delegationContextSnapshots(sessionId, sinceEventIndex = 0) {
    const result = []
    for (const entry of observed.events.slice(sinceEventIndex)) {
      if (entry.sessionId !== sessionId || entry.type !== 'user/message') continue
      const source = entry.data?.source
      if (source?.kind !== 'runtime-context' || source?.form !== 'snapshot') continue
      const flags = delegationContextFlagsFromMessages([{ source }])
      result.push({ seq: entry.seq ?? null, ...flags })
    }
    return result
  }

  function evidenceOfType(records, type, extra = {}) {
    return records.filter(record => record.type === type
      && (extra.state === undefined || record.state === extra.state)
      && (extra.layer === undefined || record.layer === extra.layer)
      && (extra.callId === undefined || record.callId === extra.callId)
      && (extra.rootCallId === undefined || record.rootCallId === extra.rootCallId))
  }

  function hostResultOf(sessionId, callId) {
    return observed.results.find(record => record.sessionId === sessionId && record.callId === callId)
  }

  function hostResultsOf(sessionId, sinceIndex = 0) {
    return observed.results.slice(sinceIndex).filter(record => record.sessionId === sessionId)
  }

  function sessionEventsSince(sessionId, sinceIndex = 0, type) {
    return observed.events.slice(sinceIndex).filter(event => event.sessionId === sessionId
      && (type === undefined || event.type === type))
  }

  function startsForParent(sessionId, sinceIndex = 0) {
    return observed.starts.slice(sinceIndex).filter(info => info.parentSessionId === sessionId)
  }

  function endsForParent(sessionId, sinceIndex = 0) {
    return observed.ends.slice(sinceIndex).filter(info => info.parentSessionId === sessionId)
  }

  function getTools(agent) {
    try {
      return (typeof ctx.get === 'function' ? ctx.get('tools') : undefined) ?? ctx.tools
    } catch {
      return undefined
    }
  }

  function getAgentTools(agent) {
    try { return agent?.ctx?.tools } catch { return undefined }
  }

  function toolNamesFor(agent) {
    try { return toolNamesOf(getAgentTools(agent)?.getAll(agent)) } catch { return [] }
  }

  function getTool(agent, name) {
    try { return getAgentTools(agent)?.get(name, agent) } catch { return undefined }
  }

  async function createAgent(sessionId, label) {
    const agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents
    if (agents === undefined || typeof agents.create !== 'function') throw new Error('host agents service is unavailable')
    const handle = await withTimeout(agents.create({
      sessionId,
      agentOptions: { provider: MOCK_PROVIDER, model: MODEL },
      meta: { cwd: process.cwd() },
    }), CREATE_TIMEOUT_MS, label + ' agent creation')
    handles.push({ handle, label, disposed: false })
    return handle
  }

  async function disposeHandle(entry) {
    if (entry === null || entry === undefined || entry.disposed) return
    entry.disposed = true
    try {
      await withTimeout(entry.handle.dispose(), DISPOSE_TIMEOUT_MS, entry.label + ' dispose')
    } catch (error) {
      failures.push(entry.label + ' dispose: ' + errorMessage(error))
    }
  }

  function followup(parent, text) {
    const createUserMessage = api.createUserMessage
    parent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }))
  }

  async function idle(parent, milliseconds = FLOW_TIMEOUT_MS) {
    await withTimeout(parent.whenIdle(), milliseconds, 'parent whenIdle')
  }

  function evidenceSummary(record) {
    return JSON.stringify({
      type: record.type,
      sessionId: record.sessionId,
      callId: record.callId,
      rootCallId: record.rootCallId,
      layer: record.layer,
      state: record.state,
      reason: record.reason,
      taskId: record.taskId,
      attemptId: record.attemptId,
      childId: record.childId,
      stage: record.stage,
    })
  }

  function expectCount(records, count, label) {
    if (!expect(records.length === count, label + ': expected ' + count + ', got ' + records.length + ' ' + records.map(evidenceSummary).join(' | '))) {
      return false
    }
    return true
  }

  /** Validate the real host-projected slim_auto_delegate schema passed to the model. */
  function checkSlimDelegateSchema(tool, label) {
    if (!expect(tool !== undefined && tool !== null && typeof tool === 'object',
      label + ': model host schema omitted slim_auto_delegate')) return
    const parameters = tool.parameters
    const properties = parameters?.properties ?? {}
    expect(parameters?.type === 'object', label + ': slim_auto_delegate parameters are not an object schema: ' + JSON.stringify(parameters))
    expect(isDeepStrictEqual(Object.keys(properties).sort(), ['prompt', 'role', 'scope']),
      label + ': slim_auto_delegate properties must be exactly role/prompt/scope, got ' + JSON.stringify(Object.keys(properties)))
    expect(Array.isArray(parameters?.required)
      && isDeepStrictEqual([...parameters.required].sort(), ['prompt', 'role']),
    label + ': slim_auto_delegate must require exactly role and prompt, got ' + JSON.stringify(parameters?.required))
    expect(properties.role?.type === 'string', label + ': slim_auto_delegate role is not a string schema')
    expect(properties.prompt?.type === 'string', label + ': slim_auto_delegate prompt is not a string schema')
    const scope = properties.scope
    const branches = Array.isArray(scope?.oneOf) ? scope.oneOf : []
    expect(scope?.type === undefined && branches.length === 2,
      label + ': slim_auto_delegate scope is not an optional two-branch oneOf: ' + JSON.stringify(scope))
    expect(branches.some(branch => branch?.type === 'string'),
      label + ': slim_auto_delegate scope oneOf has no string branch: ' + JSON.stringify(branches))
    expect(branches.some(branch => branch?.type === 'array' && branch?.items?.type === 'string'),
      label + ': slim_auto_delegate scope oneOf has no string-array branch: ' + JSON.stringify(branches))
    for (const key of ['childId', 'pipeline', 'intent', 'replaceMessageId', 'waitMode', 'inheritContext']) {
      expect(properties[key] === undefined, label + ': slim_auto_delegate schema leaks legacy control field ' + key)
    }
  }

  /** Validate the actual generated PTC SDK block for slim_auto_delegate. */
  function checkSlimDelegateSdk(systemText, label) {
    const match = systemText.match(/^  slim_auto_delegate: \{([\s\S]*?)^  \}(?: & Record<string, JsonValue>)?;/m)
    const block = match?.[1] ?? ''
    expect(match !== null, label + ': PTC SDK did not declare slim_auto_delegate')
    expect(/^    role: string;$/m.test(block), label + ': PTC slim_auto_delegate role is not required string')
    expect(/^    prompt: string;$/m.test(block), label + ': PTC slim_auto_delegate prompt is not required string')
    expect(/^    scope\?: (?:string \| string\[\]|string\[\] \| string);$/m.test(block),
      label + ': PTC slim_auto_delegate scope is not optional string | string[]: ' + JSON.stringify(block))
    for (const key of ['childId', 'pipeline', 'intent', 'replaceMessageId', 'waitMode', 'inheritContext']) {
      expect(new RegExp('^    ' + key + '\\?:').test(block) === false,
        label + ': PTC slim_auto_delegate SDK leaks legacy control field ' + key)
    }
  }

  /** Validate the real host-projected root-only workspace status schema. */
  function checkWorkspaceStatusSchema(tool, label) {
    if (!expect(tool !== undefined && tool !== null && typeof tool === 'object',
      label + ': model host schema omitted slim_auto_workspace_status')) return
    const parameters = tool.parameters
    const properties = parameters?.properties ?? {}
    expect(parameters?.type === 'object',
      label + ': slim_auto_workspace_status parameters are not an object schema: ' + JSON.stringify(parameters))
    expect(isDeepStrictEqual(Object.keys(properties).sort(), ['paths']),
      label + ': slim_auto_workspace_status properties must be exactly optional paths, got ' + JSON.stringify(Object.keys(properties)))
    expect(parameters?.required === undefined,
      label + ': slim_auto_workspace_status must not require paths, got ' + JSON.stringify(parameters?.required))
    const paths = properties.paths
    expect(paths?.type === 'array',
      label + ': slim_auto_workspace_status paths is not an array schema: ' + JSON.stringify(paths))
    expect(isDeepStrictEqual(paths?.items, { type: 'string' }),
      label + ': slim_auto_workspace_status paths items must be string: ' + JSON.stringify(paths?.items))
    expect(typeof paths?.description === 'string' && paths.description.includes('Optional')
      && paths.description.includes('relative literal') && paths.description.includes('Omit'),
    label + ': slim_auto_workspace_status paths description does not document optional literal relative paths')
    expect(typeof tool.description === 'string' && /read-only/i.test(tool.description)
      && tool.description.includes('Only a root (main) session may call it')
      && tool.description.includes('delegated children cannot use it'),
    label + ': slim_auto_workspace_status description lacks root-only/read-only meaning: ' + JSON.stringify(tool.description))
    for (const key of ['command', 'cwd', 'workdir', 'host', 'shell']) {
      expect(properties[key] === undefined, label + ': slim_auto_workspace_status schema leaks input ' + key)
    }
  }

  /** Validate the actual generated PTC SDK block for slim_auto_workspace_status. */
  function checkWorkspaceStatusSdk(systemText, label) {
    const match = systemText.match(/^  slim_auto_workspace_status: \{([\s\S]*?)^  \}(?: & Record<string, JsonValue>)?;/m)
    const block = match?.[1] ?? ''
    expect(match !== null, label + ': PTC SDK did not declare slim_auto_workspace_status')
    const fields = block.split('\n').filter(line => /^    [A-Za-z_$][A-Za-z0-9_$]*\??: /.test(line))
    expect(isDeepStrictEqual(fields, ['    paths?: string[];']),
      label + ': PTC slim_auto_workspace_status SDK must declare only optional paths: ' + JSON.stringify(block))
    expect(block.includes('relative literal paths'),
      label + ': PTC slim_auto_workspace_status SDK did not document literal relative paths: ' + JSON.stringify(block))
  }

  /** Validate one real host workspace-status success while allowing honest worktree unavailability. */
  function checkWorkspaceStatusValue(host, label, requestedPaths) {
    if (!expect(host !== undefined && host.isError === false
      && host.value !== null && typeof host.value === 'object' && !Array.isArray(host.value),
      label + ': expected a successful structured status result, got ' + JSON.stringify({
        isError: host?.isError, errorCode: host?.errorCode, errorMessage: host?.errorMessage, value: host?.value,
      }))) return undefined
    const value = host.value
    const reportedCwd = typeof value.cwd === 'string'
      ? value.cwd.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : ''
    const expectedCwd = process.cwd().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    expect(reportedCwd === expectedCwd,
      label + ': reported cwd is not the verified process workspace: ' + JSON.stringify(value.cwd))
    const worktree = value.worktree
    expect(worktree !== null && typeof worktree === 'object' && !Array.isArray(worktree),
      label + ': missing structured worktree metadata')
    if (worktree === null || typeof worktree !== 'object' || Array.isArray(worktree)) return value
    expect(worktree.tool === 'slim_auto_workspace_status' && worktree.scope === 'worktree',
      label + ': worktree marker is not slim_auto_workspace_status/worktree: '
      + JSON.stringify({ tool: worktree.tool, scope: worktree.scope }))
    expect(isDeepStrictEqual(worktree.paths?.requested, requestedPaths),
      label + ': requested literal paths changed: ' + JSON.stringify(worktree.paths?.requested))
    const fsOccupancy = worktree.occupancy
    expect(fsOccupancy !== null && typeof fsOccupancy === 'object' && fsOccupancy.status === 'ok'
      && Array.isArray(fsOccupancy.entries),
    label + ': requested-path filesystem metadata is not useful: ' + JSON.stringify(fsOccupancy))
    if (Array.isArray(fsOccupancy?.entries)) {
      expect(fsOccupancy.entries.length === requestedPaths.length,
        label + ': filesystem metadata entry count mismatch: ' + JSON.stringify(fsOccupancy.entries))
      expect(isDeepStrictEqual(worktree.paths?.forwarded, requestedPaths),
        label + ': filesystem-verified paths were not forwarded exactly: ' + JSON.stringify(worktree.paths?.forwarded))
      expect(isDeepStrictEqual(worktree.paths?.excluded, []),
        label + ': excluded paths on valid requested files: ' + JSON.stringify(worktree.paths?.excluded))
    }
    const git = worktree.git
    expect(git !== null && typeof git === 'object' && !Array.isArray(git),
      label + ': missing git/worktree report')
    if (git !== null && typeof git === 'object' && !Array.isArray(git)) {
      expect(['ok', 'incomplete', 'git-unavailable', 'not_repository'].includes(git.status),
        label + ': unexpected git worktree status: ' + JSON.stringify(git.status))
      expect(git.unstaged?.status === 'not_checked' && typeof git.unstaged?.reason === 'string',
        label + ': unstaged worktree state was claimed without being checked')
      expect(git.clean === null || git.clean === false,
        label + ': unavailable or partial worktree data must never claim a clean tree: ' + JSON.stringify(git.clean))
      expect(git.pathScope === (requestedPaths.length === 0 ? 'worktree' : 'requested'),
        label + ': git report path scope = ' + JSON.stringify(git.pathScope))
      if (git.status === 'git-unavailable' || git.status === 'not_repository') {
        expect(git.clean === null && git.staged?.status === 'unavailable' && git.untracked?.status === 'unavailable',
          label + ': unavailable worktree output is not honest: ' + JSON.stringify(git))
      }
    }
    const registryOccupancy = value.occupancy
    expect(registryOccupancy !== null && typeof registryOccupancy === 'object'
      && registryOccupancy.visibility === 'same-process-registry-only'
      && Array.isArray(registryOccupancy.reservations) && Array.isArray(registryOccupancy.paths)
      && registryOccupancy.complete === true && registryOccupancy.truncated === false,
    label + ': missing complete same-process app-layer occupancy metadata: ' + JSON.stringify(registryOccupancy))
    if (registryOccupancy !== null && typeof registryOccupancy === 'object' && Array.isArray(registryOccupancy.paths)) {
      expect(registryOccupancy.paths.length === requestedPaths.length,
        label + ': app-layer occupancy path count mismatch: ' + JSON.stringify(registryOccupancy.paths))
      for (const entry of registryOccupancy.paths) {
        expect(entry?.status === 'checked' && Array.isArray(entry.matches)
          && entry.otherRootOverlap !== null && typeof entry.otherRootOverlap === 'object'
          && entry.truncated === false, label + ': app-layer path result not checked: ' + JSON.stringify(entry))
      }
    }
    return value
  }

  /** Require a model-visible, body-entered structured INVALID_ARGUMENT result. */
  function checkStructuredInvalid(sessionId, callId, field, label, options = {}) {
    const host = hostResultOf(sessionId, callId)
    const value = host?.value
    expect(host !== undefined && host.isError === false && value?.status === 'failed'
      && value?.code === 'INVALID_ARGUMENT' && value?.field === field
      && typeof value?.nextAction === 'string' && value.nextAction.length > 0
      && value?.taskId === undefined && value?.childId === undefined,
    label + ': expected structured INVALID_ARGUMENT field ' + field + ', got ' + JSON.stringify({
      isError: host?.isError, errorCode: host?.errorCode, errorMessage: host?.errorMessage, value,
    }))
    expect(String(host?.contentText ?? '').includes('Delegation failed (INVALID_ARGUMENT)')
      && String(host?.contentText ?? '').includes('Field: ' + field)
      && String(host?.contentText ?? '').includes('Next action: ' + String(value?.nextAction)),
    label + ': rendered refusal lacks code/field/nextAction: ' + String(host?.contentText ?? '').slice(0, 800))
    checkEnteredCall(sessionId, callId, options.rootCallId ?? callId, options.layer ?? 'native',
      options.evidenceSince, options.startSince, {
        requireNotDispatched: true,
        ...(options.entryName === undefined ? {} : { entryName: options.entryName }),
      })
    return value
  }

  /**
   * Common host/evidence checks for one real entered delegation call.
   * layer is 'native' or 'ptc-inner'; resultState is 'returned' normally.
   */
  function checkEnteredCall(sessionId, callId, rootCallId, layer, evSince, startSince, options = {}) {
    const records = evidenceFor(sessionId, callId, evSince)
    const observedEvents = evidenceOfType(records, 'entry.observed', { callId })
    const results = evidenceOfType(records, 'entry.result', { callId })
    if (!expectCount(observedEvents, 1, 'entry.observed for ' + callId)) return
    expect(observedEvents[0].state === 'entered' && observedEvents[0].layer === layer,
      'entry.observed fields for ' + callId + ': ' + evidenceSummary(observedEvents[0]))
    expect(observedEvents[0].rootCallId === rootCallId,
      'entry.observed rootCallId ' + String(observedEvents[0].rootCallId) + ' !== host ' + rootCallId)
    if (observedEvents[0].sessionId !== undefined) {
      expect(observedEvents[0].sessionId === sessionId, 'entry.observed sessionId mismatch for ' + callId)
    }
    if (options.entryName !== undefined) {
      expect(observedEvents[0].entryName === options.entryName,
        'entry.observed entryName for ' + callId + ' = ' + JSON.stringify(observedEvents[0].entryName) + ', expected ' + JSON.stringify(options.entryName))
    }
    if (!expectCount(results, 1, 'entry.result for ' + callId)) return
    expect(results[0].state === (options.resultState ?? 'returned') && results[0].layer === layer,
      'entry.result fields for ' + callId + ': ' + evidenceSummary(results[0]))
    expect(results[0].rootCallId === rootCallId,
      'entry.result rootCallId ' + String(results[0].rootCallId) + ' !== host ' + rootCallId)
    if (options.entryName !== undefined) {
      expect(results[0].entryName === options.entryName,
        'entry.result entryName for ' + callId + ' = ' + JSON.stringify(results[0].entryName) + ', expected ' + JSON.stringify(options.entryName))
    }
    if (options.requireNotDispatched !== true) {
      const requested = evidenceOfType(records, 'dispatch.requested', { callId })
      if (!expectCount(requested, 1, 'dispatch.requested for ' + callId)) return
      expect(requested[0].rootCallId === rootCallId, 'dispatch.requested rootCallId mismatch for ' + callId)
      expect(requested[0].sessionId === sessionId, 'dispatch.requested sessionId mismatch for ' + callId)
      const phases = evidenceOfType(records, 'dispatch.phase', { callId })
      const states = phases.map(record => record.state)
      for (const state of ['preflight', 'start-confirmed', 'returned']) {
        expect(states.filter(value => value === state).length === 1,
          'dispatch.phase ' + state + ' count for ' + callId + ': ' + JSON.stringify(states))
      }
      for (const phase of phases) {
        expect(phase.sessionId === sessionId, 'dispatch.phase sessionId mismatch for ' + callId)
        expect(phase.rootCallId === rootCallId, 'dispatch.phase rootCallId mismatch for ' + callId)
      }
      const allStarts = startsForParent(sessionId, startSince)
      const starts = options.startLimit === undefined ? allStarts : allStarts.slice(0, options.startLimit)
      if (!expectCount(starts, 1, 'subagent/start for ' + sessionId + ' around ' + callId)) return
      const hostResult = hostResultOf(sessionId, callId)
      expect(hostResult !== undefined, 'host tools/result record missing for ' + callId)
      const value = hostResult?.value
      expect(value?.status === (options.resultStatus ?? 'completed'), 'orchestrator result status for ' + callId + ': ' + String(value?.status))
      const confirmed = phases.find(record => record.state === 'start-confirmed')
      const returned = phases.find(record => record.state === 'returned')
      if (confirmed !== undefined) {
        expect(confirmed.childId === starts[0].id, 'start-confirmed childId does not equal host subagent/start id for ' + callId)
        expect(confirmed.childId === value?.childId, 'start-confirmed childId does not equal result childId for ' + callId)
        const preflight = phases.find(record => record.state === 'preflight')
        const order = [preflight, confirmed, returned].map(record => record === undefined ? -1 : phases.indexOf(record))
        expect(order[0] >= 0 && order[0] < order[1] && order[1] < order[2],
          'dispatch.phase order for ' + callId + ': ' + JSON.stringify(states))
      }
    } else {
      expect(evidenceOfType(records, 'dispatch.requested', { callId }).length === 0, 'unexpected dispatch.requested for ' + callId)
      expect(evidenceOfType(records, 'dispatch.phase', { callId }).length === 0, 'unexpected dispatch.phase for ' + callId)
    }
  }

  let api
  let adapterHandle
  let offGuard
  let offAdapterGuard
  let offEvidence
  let offStarts
  let offEnds
  let offSessionEvents
  let offToolResults
  let offToolsChange
  let offAgentCreated
  let offPtcBind
  let ptcScope
  let ptcRegistry
  let usePtcWrapper = false
  let ptcRootLift
  let ptcKey
  let pluginEntry
  let pluginCtx
  let settings
  let configStore
  let progressTracker
  let ToolStep
  let defineTool
  let createScope
  let bindScopeParent
  let serializeToolResult
  const plannedPtc = new Set()

  async function scenario(name, body) {
    const before = failures.length
    const details = {}
    try {
      await body(details)
    } catch (error) {
      failures.push(name + ': ' + errorMessage(error))
    }
    scenarioResults[name] = { pass: failures.length === before, ...details }
  }

  try {
    const hostVersion = hostRequire('@deepseek-ai/dsh/package.json').version
    expect(hostVersion === HOST_VERSION, 'host version ' + JSON.stringify(hostVersion) + ' !== ' + HOST_VERSION)

    const llmModule = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-llm')).href)
    const toolsModule = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-tools')).href)
    const pipelineModule = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-tools/pipeline')).href)
    const scopeModule = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-scope')).href)
    const ptcModule = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-tool-registry-ptc')).href)
    api = llmModule
    defineTool = toolsModule.defineTool
    ToolStep = pipelineModule.ToolStep
    createScope = scopeModule.createScope
    bindScopeParent = scopeModule.bindScopeParent
    const PtcToolRegistry = ptcModule.PtcToolRegistry
    expect(typeof api.LlmAdapter === 'function' && typeof api.createUserMessage === 'function'
      && typeof api.isAgentLoopRequest === 'function', 'host LLM helpers are unavailable')
    expect(typeof defineTool === 'function' && typeof ToolStep?.capture === 'function', 'host defineTool/ToolStep are unavailable')
    expect(typeof createScope === 'function' && typeof bindScopeParent === 'function', 'host scope helpers are unavailable')
    expect(typeof PtcToolRegistry === 'function', 'official PtcToolRegistry is unavailable')

    try {
      const agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents
      expect(agents !== undefined && typeof agents.list === 'function', 'host agents service is unavailable')
    } catch { expect(false, 'host agents service could not be read') }

    pluginEntry = [...ctx.loader.entries()].find(entry => entry.options?.id === 'auto-slim')
    pluginCtx = pluginEntry?.fiber?.ctx
    const pluginNamespace = pluginEntry?.moduleNamespace
    expect(pluginEntry !== undefined && pluginCtx !== undefined, 'loaded auto-slim entry context is unavailable')
    expect(typeof pluginNamespace?.getSessionSettings === 'function' && typeof pluginNamespace?.getProgressTracker === 'function',
      'loaded auto-slim probe accessors are unavailable')
    if (typeof pluginNamespace?.getSessionSettings === 'function') {
      settings = pluginNamespace.getSessionSettings(pluginCtx) ?? pluginNamespace.getSessionSettings(ctx)
    }
    if (typeof pluginNamespace?.getProgressTracker === 'function') {
      progressTracker = pluginNamespace.getProgressTracker(pluginCtx) ?? pluginNamespace.getProgressTracker(ctx)
    }
    expect(settings !== null && settings !== undefined && typeof settings.setSession === 'function',
      'real session settings (for config-change fixtures) are unavailable')
    expect(progressTracker !== null && progressTracker !== undefined && typeof progressTracker.snapshot === 'function',
      'real progress tracker snapshot is unavailable')
    if (typeof pluginNamespace?.getConfigStore === 'function') {
      configStore = pluginNamespace.getConfigStore(pluginCtx) ?? pluginNamespace.getConfigStore(ctx)
    }
    expect(configStore !== undefined && configStore !== null && typeof configStore.current === 'function',
      'real config store (for the aggressive-strategy fixture) is unavailable')

    const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined) ?? ctx.llm
    const subagents = (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined) ?? ctx.subagents
    expect(llm !== undefined && typeof llm.registerAdapter === 'function', 'ctx.llm.registerAdapter is unavailable')
    expect(subagents !== undefined && typeof subagents.startActivation === 'function', 'ctx.subagents.startActivation is unavailable')
    expect(typeof ctx.tools?.guard === 'function', 'ctx.tools.guard is unavailable')

    // Observers subscribed before any fixture agent is created.
    offSessionEvents = addTeardown(ctx.on('session/event', (session, event) => {
      observed.events.push({
        sessionId: session?.id ?? null,
        type: event?.type ?? null,
        seq: event?.seq ?? null,
        data: event?.data,
        event,
      })
    }, { global: true }))
    offStarts = addTeardown(ctx.on('subagent/start', info => {
      observed.starts.push({
        id: info?.id ?? null,
        parentSessionId: info?.parentSessionId ?? null,
        provider: info?.provider ?? null,
        local: info?.local ?? null,
        runId: info?.runId ?? null,
      })
    }))
    offEnds = addTeardown(ctx.on('subagent/end', info => {
      observed.ends.push({
        id: info?.id ?? null,
        parentSessionId: info?.parentSessionId ?? null,
        provider: info?.provider ?? null,
        stopReason: info?.stopReason ?? null,
      })
    }))
    offEvidence = addTeardown(ctx.on('auto-slim/evidence', record => {
      if (record !== null && typeof record === 'object' && !Array.isArray(record)) observed.evidence.push({ ...record })
    }))
    offToolsChange = addTeardown(ctx.on('tools/change', () => {
      observed.changes.push(Date.now())
    }))
    offAgentCreated = addTeardown(ctx.on('agent/created', (payload) => {
      const agent = payload?.agent
      observed.created.push({
        sessionId: agent?.session?.id ?? null,
        parentSession: agent?.session?.header?.parentSession ?? null,
      })
    }))
    offToolResults = addTeardown(ctx.on('tools/result', (exec, result) => {
      const record = serializeToolResult(exec, result)
      observed.results.push(record)
    }))

    // One-call delayed-start wrapper around the real host subagent start.
    let delayedWrapper = null

    // Official PTC root on one shared child scope. Only planned parent agents
    // are bound to it (before the plugin's agent/created listener); native
    // agents and delegated children keep their own host root behavior.
    ptcKey = { probe: 'delegation-entry-ptc-root', id }
    offPtcBind = addTeardown(ctx.on('agent/created', (payload) => {
      const agent = payload?.agent
      const sessionId = agent?.session?.id
      if (typeof sessionId === 'string' && plannedPtc.has(sessionId)) {
        bindScopeParent(agent, ptcKey)
      }
    }, { prepend: true }))
    await ctx.plugin({
      name: 'delegation-entry-probe-ptc-root',
      inject: ['tools', 'systemPrompt', 'ptcRuntime'],
      apply(scopedBase) {
        ptcScope = createScope(scopedBase, ptcKey)
        const owner = ptcScope.ctx
        ptcRegistry = new PtcToolRegistry(owner, { name: 'run_code', host: 'bound' })
        const wrapper = {
          register: ptcRegistry.register.bind(ptcRegistry), include: ptcRegistry.include.bind(ptcRegistry),
          get: ptcRegistry.get.bind(ptcRegistry), getAll: ptcRegistry.getAll.bind(ptcRegistry),
          get bindings() { return usePtcWrapper ? undefined : ptcRegistry.bindings.bind(ptcRegistry) },
        }
        ptcRootLift = owner.effect(function* () {
          yield owner.tools.setRoot(wrapper)
          yield owner.systemPrompt.section({ name: 'tools:ptc-only', order: owner.systemPrompt.getSectionOrder('PTC_ONLY'),
            interpolate: false, text: ({ toolStep }) => ptcRegistry.declaredBy(toolStep) ? '`run_code` is the only directly callable tool.' : '' })
          yield owner.systemPrompt.section({ name: 'tools:sdk', order: owner.systemPrompt.getSectionOrder('TOOLS_SDK'),
            interpolate: false, text: ({ toolStep }) => ptcRegistry.declaredBy(toolStep) ? ptcRegistry.renderSdk(toolStep) : '' })
        })
      },
    })
    expect(ptcRegistry !== undefined && ptcScope !== undefined, 'official PTC root scope was not created')

    serializeToolResult = (exec, result) => {
      let sessionId = null
      let argsDescription
      try { sessionId = exec?.agent?.session?.id ?? null } catch { sessionId = null }
      try { argsDescription = exec?.arguments?.description } catch { argsDescription = undefined }
      return {
        sessionId,
        callId: exec?.callId ?? null,
        rootCallId: exec?.rootCallId ?? null,
        name: exec?.name ?? null,
        nested: exec?.parent !== undefined && exec?.parent !== null,
        hasToolStep: exec?.toolStep !== undefined,
        definitionName: exec?.definition?.name ?? null,
        isError: result?.isError === true,
        errorCode: result?.error?.info?.code ?? null,
        errorName: result?.error?.info?.name ?? null,
        errorMessage: typeof result?.error?.message === 'string' ? result.error.message : null,
        value: result?.isError === false ? result.value : undefined,
        contentText: contentText(result?.content),
        argsDescription: typeof argsDescription === 'string' ? argsDescription : undefined,
        hasMeta: result?.meta !== undefined,
        meta: result?.meta,
        additionalContexts: Array.isArray(result?.additionalContexts) ? result.additionalContexts : undefined,
        concludesTurn: result?.concludesTurn === true,
        resultKeys: result !== null && typeof result === 'object' ? Object.keys(result).sort() : [],
        resultJsonShape: measureJsonShape(result),
      }
    }

    // Local in-memory adapter. No provider credential/network is needed.
    const ProbeAdapter = class DelegationEntryProbeAdapter extends api.LlmAdapter {
      async listModels(provider) {
        return [{ provider, id: MODEL, name: MODEL, description: 'delegation-entry isolated local mock' }]
      }
      async resolveModel(provider, model) {
        if (model !== MODEL) throw new Error('delegation-entry probe has no model ' + JSON.stringify(model))
        return {
          provider, id: model, name: model, context: { contextWindow: 131072 },
          reasoning: { efforts: [{ id: 'low', name: 'low' }], defaultEffort: 'low' },
        }
      }
      async *stream(options) {
        if (options?.provider !== MOCK_PROVIDER) throw new Error('delegation-entry probe received non-local provider ' + JSON.stringify(options?.provider))
        const sessionId = typeof options?.sessionId === 'string' ? options.sessionId : null
        const tools = toolNamesOf(options?.tools)
        const system = typeof options?.system === 'string' ? options.system : ''
        const messages = JSON.stringify(options?.messages ?? [])
        const prompt = system + '\n' + messages
        const delegationContext = delegationContextFlagsFromMessages(options?.messages)
        const call = {
          index: mockCalls.length,
          sessionId,
          tools,
          hasSystem: system.length > 0,
          prompt,
          messages,
          isParentHandler: sessionId !== null && handlers.has(sessionId),
          delegationContextNonEmpty: delegationContext.nonEmpty,
          delegationContextSectionCount: delegationContext.sectionCount,
          runtimeContextSnapshotSeen: delegationContext.snapshotSeen,
          delegationFeedbackSeen: delegationContext.feedbackSeen,
          delegationNonEntrySeen: delegationContext.nonEntrySeen,
          delegationUnclassifiedSeen: delegationContext.unclassifiedSeen,
          delegationAdvisorySeen: delegationContext.advisorySeen,
          delegationAdvisoryRepeatSeen: delegationContext.advisoryRepeatSeen,
        }
        mockCalls.push(call)
        const handler = sessionId === null ? undefined : handlers.get(sessionId)
        if (handler !== undefined) {
          const n = handler.calls
          handler.calls += 1
          handler.records.push(call)
          yield* handler.fn({ options, call, n, sessionId })
          return
        }
        // Delegated child turn: deterministic final text keyed by a marker in
        // its task prompt. A gate can deliberately hold one child running.
        for (const forbidden of forbiddenChildMarkers) {
          if (call.prompt.includes(forbidden)) unexpectedChildCalls.push({ sessionId, forbidden })
        }
        let matched
        for (const [marker, spec] of childPrompts) {
          if (call.prompt.includes(marker)) { matched = { marker, ...spec }; break }
        }
        if (matched === undefined) {
          unexpectedChildCalls.push({ sessionId, marker: null })
          yield* emitText('DE_UNEXPECTED_CHILD ' + String(sessionId))
          return
        }
        childToolCalls.push({ sessionId, marker: matched.marker, tools: call.tools })
        if (matched.gate !== undefined) await withTimeout(matched.gate.promise, 60_000, 'held child gate')
        yield* emitText(matched.reply)
      }
    }

    offAdapterGuard = addTeardown(ctx.on('llm/stream', (options, next) => {
      const provider = typeof options?.provider === 'string' ? options.provider : ''
      const hasPurpose = typeof options?.purpose === 'string' && options.purpose.length > 0
      if (provider === MOCK_PROVIDER && !hasPurpose && api.isAgentLoopRequest(options)) return next()
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'DELEGATION_ENTRY_PROBE_BLOCKED', message: 'delegation-entry probe blocked a non-local or auxiliary request' } } }
      })()
    }, { global: true, prepend: true }))

    adapterHandle = llm.registerAdapter([MOCK_PROVIDER], new ProbeAdapter())
    offGuard = typeof adapterHandle === 'function'
      ? addTeardown(adapterHandle)
      : (typeof adapterHandle?.dispose === 'function' ? addTeardown(() => adapterHandle.dispose()) : undefined)

    // ── 1. Native normal explicit spawn ────────────────────────────────
    await scenario('native-normal', async (details) => {
      const sessionId = 'de-entry-native-normal-' + id
      const handle = await createAgent(sessionId, 'native-normal')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const childMarker = 'DE_CHILD_NATIVE_NORMAL_' + id
      addChildPrompt(childMarker, 'DE_CHILD_DONE_NATIVE_NORMAL_' + id)
      const state = { toolCallId: null }
      const h = addHandler(sessionId, async function* ({ n, call }) {
        if (n === 0) {
          expect(call.tools.includes('orchestrator'), 'native normal: parent first step lacks orchestrator')
          state.toolCallId = 'de-native-normal-call-' + randomUUID()
          yield* emitToolCall(state.toolCallId, 'orchestrator', {
            role: 'explorer', intent: 'spawn', prompt: childMarker, description: 'DE_NATIVE_NORMAL_' + id,
          })
          return
        }
        yield* emitText('DE_PARENT_FINAL_NATIVE_NORMAL_' + id)
      })
      try {
        await waitFor(() => getTool(parent, 'orchestrator') !== undefined, SETTLE_TIMEOUT_MS, 'native normal orchestrator registration')
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const resultIndex = observed.results.length
        const startIndex = observed.starts.length
        followup(parent, 'DE_PARENT_PROMPT_NATIVE_NORMAL_' + id)
        await waitFor(() => h.calls >= 2, FLOW_TIMEOUT_MS, 'native normal: parent final model call')
        await idle(parent)
        const callId = state.toolCallId
        expect(typeof callId === 'string' && callId.length > 0, 'native normal: no host call id recorded')
        const callEvents = sessionEventsSince(sessionId, eventIndex, 'tool/call').filter(event => event.data?.callId === callId && event.data?.name === 'orchestrator')
        expectCount(callEvents, 1, 'native normal host tool/call')
        checkEnteredCall(sessionId, callId, callId, 'native', evIndex, startIndex)
        const resultEvent = sessionEventsSince(sessionId, eventIndex, 'tool/result').find(event => eventMessageId(event) === callId)
        expect(resultEvent !== undefined && sessionEventText(resultEvent).includes('DE_CHILD_DONE_NATIVE_NORMAL_' + id),
          'native normal: child completion text not in parent tool result')
        const records = evidenceFor(sessionId, callId, evIndex)
        expect(evidenceOfType(records, 'dispatch.requested', { callId }).length === 1, 'native normal: expected one dispatch.requested')
        expect(observed.evidence.slice(evIndex).filter(record => record.type === 'entry.surface' && record.layer === 'native' && record.state === 'own').length > 0,
          'native normal: no native own entry.surface proof observed')
        details.checks = {
          oneEntryObserved: true,
          oneRequested: true,
          oneStart: startsForParent(sessionId, startIndex).length,
          oneHostToolCall: callEvents.length,
          resultHasChildCompletion: true,
        }
        expect(unexpectedChildCalls.length === 0, 'native normal unexpected child calls: ' + JSON.stringify(unexpectedChildCalls))
        if (h.records.length < 2) failures.push('native normal: parent model did not continue after child completion')
      } finally {
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 1b. Native slim_auto_delegate contract, normalization, refusals, advisory ──
    await scenario('native-slim-delegate', async (details) => {
      const sessionId = 'de-entry-native-slim-' + id
      const handle = await createAgent(sessionId, 'native-slim')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const childMarkerSlim = 'DE_CHILD_NATIVE_SLIM_VALID_' + id
      const childMarkerLegacy = 'DE_CHILD_NATIVE_SPAWN_ELIDED_' + id
      const childMarkerFinal = 'DE_CHILD_NATIVE_SLIM_FINAL_' + id
      const invalidPrompt = 'DE_NATIVE_SLIM_INVALID_PROMPT_' + id
      addChildPrompt(childMarkerSlim, 'DE_CHILD_DONE_NATIVE_SLIM_' + id)
      addChildPrompt(childMarkerLegacy, 'DE_CHILD_DONE_NATIVE_SPAWN_ELIDED_' + id)
      addChildPrompt(childMarkerFinal, 'DE_CHILD_DONE_NATIVE_SLIM_FINAL_' + id)
      forbiddenChildMarkers.push(invalidPrompt)
      const steps = [
        {
          name: 'slim-normalized-string-scope', tool: 'slim_auto_delegate', outcome: 'spawn', entryName: 'slim_auto_delegate',
          args: { role: '  FiXeR  ', prompt: childMarkerSlim, scope: 'src/native-slim.js' },
          childReply: 'DE_CHILD_DONE_NATIVE_SLIM_' + id,
        },
        { name: 'slim-missing-role', tool: 'slim_auto_delegate', outcome: 'host-invalid', schemaField: 'role', args: { prompt: invalidPrompt } },
        { name: 'slim-missing-prompt', tool: 'slim_auto_delegate', outcome: 'host-invalid', schemaField: 'prompt', args: { role: 'explorer' } },
        { name: 'slim-scope-number', tool: 'slim_auto_delegate', outcome: 'host-invalid', schemaField: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: 42 } },
        { name: 'slim-scope-array-nonstring', tool: 'slim_auto_delegate', outcome: 'host-invalid', schemaField: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: ['src/ok.js', 7] } },
        { name: 'slim-scope-null', tool: 'slim_auto_delegate', outcome: 'host-invalid', schemaField: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: null } },
        { name: 'slim-missing-write-scope', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt } },
        { name: 'slim-scope-glob-string', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: 'src/*.js' } },
        { name: 'slim-scope-glob-array', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: ['src/ok.js', 'src/[ab].js'] } },
        { name: 'slim-scope-multiline-string', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: 'src/a.js\nsrc/b.js' } },
        { name: 'slim-scope-nul-string', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: 'src/a.js' + String.fromCharCode(0) + 'x' } },
        { name: 'slim-scope-surrounding-whitespace', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: '  src/a.js  ' } },
        { name: 'slim-scope-blank-string', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: '   ' } },
        { name: 'slim-scope-empty-array', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: [] } },
        { name: 'slim-scope-blank-entry', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: ['src/ok.js', '   '] } },
        { name: 'slim-blank-role', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'role', args: { role: '   ', prompt: invalidPrompt } },
        { name: 'slim-blank-prompt', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'prompt', args: { role: 'explorer', prompt: '   ' } },
        { name: 'slim-legacy-childId', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'childId', args: { role: 'explorer', prompt: invalidPrompt, childId: 'not-a-child' } },
        { name: 'slim-legacy-pipeline', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'pipeline', args: { role: 'explorer', prompt: invalidPrompt, pipeline: [{ role: 'explorer', prompt: invalidPrompt }] } },
        { name: 'slim-legacy-intent', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'intent', args: { role: 'explorer', prompt: invalidPrompt, intent: 'spawn' } },
        { name: 'slim-legacy-replaceMessageId', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'replaceMessageId', args: { role: 'explorer', prompt: invalidPrompt, replaceMessageId: 'pending-message' } },
        { name: 'slim-legacy-waitMode', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'waitMode', args: { role: 'explorer', prompt: invalidPrompt, waitMode: 'background' } },
        { name: 'slim-legacy-inheritContext', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'inheritContext', args: { role: 'explorer', prompt: invalidPrompt, inheritContext: false } },
        { name: 'slim-legacy-description', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'description', args: { role: 'explorer', prompt: invalidPrompt, description: 'legacy label' } },
        {
          name: 'legacy-spawn-elides-all-blank-placeholders', tool: 'orchestrator', outcome: 'spawn',
          args: { role: 'explorer', intent: 'spawn', prompt: childMarkerLegacy, childId: '   ', replaceMessageId: '\t', pipeline: [] },
          childReply: 'DE_CHILD_DONE_NATIVE_SPAWN_ELIDED_' + id,
        },
        { name: 'legacy-spawn-nonempty-childId', tool: 'orchestrator', outcome: 'invalid', field: 'childId', args: { role: 'explorer', intent: 'spawn', prompt: invalidPrompt, childId: 'not-a-child' } },
        { name: 'legacy-spawn-nonempty-pipeline', tool: 'orchestrator', outcome: 'invalid', field: 'pipeline', args: { role: 'explorer', intent: 'spawn', prompt: invalidPrompt, pipeline: [{ role: 'explorer', prompt: invalidPrompt }] } },
        { name: 'advisory-changed-prompt-1', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'intent', args: { role: 'explorer', prompt: 'DE_NATIVE_ADVISORY_ONE_' + id, intent: 'spawn' } },
        { name: 'advisory-changed-prompt-2', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'intent', args: { role: 'explorer', prompt: 'DE_NATIVE_ADVISORY_TWO_' + id, intent: 'spawn' } },
        { name: 'advisory-changed-prompt-3', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'intent', args: { role: 'explorer', prompt: 'DE_NATIVE_ADVISORY_THREE_' + id, intent: 'spawn' } },
        {
          name: 'slim-final-valid-clears-advisory', tool: 'slim_auto_delegate', outcome: 'spawn', entryName: 'slim_auto_delegate',
          args: { role: 'explorer', prompt: childMarkerFinal },
          childReply: 'DE_CHILD_DONE_NATIVE_SLIM_FINAL_' + id,
        },
      ]
      const state = { callIds: [], startIndexes: [], steps }
      const h = addHandler(sessionId, async function* ({ n, call, options }) {
        if (n === 0) {
          const names = toolNamesOf(options?.tools)
          expect(names.includes('orchestrator') && names.includes('slim_auto_delegate'),
            'native slim: real model host tools lack orchestrator/slim_auto_delegate: ' + JSON.stringify(names))
          checkSlimDelegateSchema(options?.tools?.find(tool => tool.name === 'slim_auto_delegate'), 'native slim')
        }
        if (n < steps.length) {
          const step = steps[n]
          const callId = 'de-native-slim-' + n + '-' + randomUUID()
          state.callIds.push(callId)
          state.startIndexes.push(observed.starts.length)
          yield* emitToolCall(callId, step.tool, step.args)
          return
        }
        yield* emitText('DE_PARENT_FINAL_NATIVE_SLIM_' + id + '_' + n)
      })
      try {
        await waitFor(() => getTool(parent, 'orchestrator') !== undefined && getTool(parent, 'slim_auto_delegate') !== undefined,
          SETTLE_TIMEOUT_MS, 'native slim: both orchestrator and slim_auto_delegate registration')
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const startIndex = observed.starts.length
        const createdIndex = observed.created.length
        followup(parent, 'DE_PARENT_PROMPT_NATIVE_SLIM_' + id)
        await waitFor(() => h.calls >= steps.length + 1, FLOW_TIMEOUT_MS, 'native slim: final model call')
        await idle(parent)
        expect(state.callIds.length === steps.length, 'native slim: not every case was emitted')
        let expectedStarts = 0
        for (let index = 0; index < steps.length; index += 1) {
          const step = steps[index]
          const callId = state.callIds[index]
          const label = 'native slim ' + step.name
          if (step.outcome === 'host-invalid') {
            const host = hostResultOf(sessionId, callId)
            expect(host !== undefined && host.isError === true && host.errorCode === 'INVALID_ARGS',
              label + ': expected host schema INVALID_ARGS, got ' + JSON.stringify({
                isError: host?.isError, errorCode: host?.errorCode, errorMessage: host?.errorMessage, value: host?.value,
              }))
            const refusalText = String(host?.errorMessage ?? '') + '\n' + String(host?.contentText ?? '')
            expect(refusalText.includes(step.schemaField), label + ': host schema refusal did not identify ' + step.schemaField + ': ' + refusalText.slice(0, 600))
            const records = evidenceFor(sessionId, callId, evIndex)
            expect(evidenceOfType(records, 'entry.observed', { callId }).length === 0, label + ': host schema refusal entered the tool body')
            expect(evidenceOfType(records, 'dispatch.requested', { callId }).length === 0, label + ': host schema refusal produced dispatch.requested')
            continue
          }
          if (step.outcome === 'invalid') {
            checkStructuredInvalid(sessionId, callId, step.field, label, {
              layer: 'native', evidenceSince: evIndex, startSince: startIndex,
              ...(step.entryName === undefined ? {} : { entryName: step.entryName }),
            })
            continue
          }
          const host = hostResultOf(sessionId, callId)
          expect(host?.isError === false && host?.value?.status === 'completed'
            && typeof host?.value?.childId === 'string' && host.value.childId.length > 0,
          label + ': successful spawn did not return a completed real child: ' + JSON.stringify({
            isError: host?.isError, value: host?.value, errorCode: host?.errorCode,
          }))
          expect(String(host?.contentText ?? '').includes(step.childReply), label + ': child completion missing from result')
          checkEnteredCall(sessionId, callId, callId, 'native', evIndex, state.startIndexes[index], {
            startLimit: 1,
            ...(step.entryName === undefined ? {} : { entryName: step.entryName }),
          })
          const callStart = state.startIndexes[index]
          const callEnd = state.startIndexes[index + 1] ?? observed.starts.length
          const callStarts = observed.starts.slice(callStart, callEnd)
            .filter(info => info.parentSessionId === sessionId)
          expect(callStarts.length === 1,
            label + ': expected exactly one observed start in its call interval, got ' + callStarts.length)
          expect(callStarts.length === 1 && callStarts[0].id === host?.value?.childId,
            label + ': call interval start does not match completed result/confirm childId: '
            + JSON.stringify({ starts: callStarts.map(info => info.id), resultChildId: host?.value?.childId }))
          expectedStarts += 1
        }
        const starts = startsForParent(sessionId, startIndex)
        expect(starts.length === expectedStarts, 'native slim: expected ' + expectedStarts + ' real starts, got ' + starts.length)
        for (let index = 0; index < steps.length; index += 1) {
          const step = steps[index]
          if (step.outcome === 'spawn') continue
          const callStart = state.startIndexes[index]
          const callEnd = state.startIndexes[index + 1] ?? observed.starts.length
          const callStarts = observed.starts.slice(callStart, callEnd)
            .filter(info => info.parentSessionId === sessionId)
          expect(callStarts.length === 0,
            'native slim ' + step.name + ': invalid call observed ' + callStarts.length + ' child start(s): '
            + JSON.stringify(callStarts.map(info => info.id)))
        }
        expect(observed.created.slice(createdIndex).filter(item => item.parentSession === sessionId).length === expectedStarts,
          'native slim: expected ' + expectedStarts + ' child agents, got '
          + observed.created.slice(createdIndex).filter(item => item.parentSession === sessionId).length)
        expect(observed.evidence.slice(evIndex).filter(record => record.type === 'dispatch.requested'
          && record.sessionId === sessionId).length === expectedStarts,
        'native slim: dispatch.requested count differs from successful starts')
        expect(observed.evidence.slice(evIndex).some(record => record.type === 'entry.surface'
          && record.layer === 'native' && record.state === 'own' && record.entryName === 'slim_auto_delegate'),
        'native slim: no native own entry.surface proof labelled slim_auto_delegate observed')
        const advisoryOne = steps.findIndex(step => step.name === 'advisory-changed-prompt-1')
        const advisoryThree = steps.findIndex(step => step.name === 'advisory-changed-prompt-3')
        const finalValid = steps.findIndex(step => step.name === 'slim-final-valid-clears-advisory')
        expect(advisoryOne >= 0 && advisoryThree === advisoryOne + 2 && finalValid === advisoryThree + 1,
          'native slim: internal advisory step layout wrong')
        expect(h.records[advisoryOne + 1]?.delegationAdvisorySeen === false
          && h.records[advisoryThree]?.delegationAdvisorySeen === false,
        'native slim: repetition advisory appeared before three consecutive same-field failures with changed prompts')
        expect(h.records[finalValid]?.delegationAdvisorySeen === true
          && h.records[finalValid]?.delegationAdvisoryRepeatSeen === true,
        'native slim: changed-prompt same-shape invalid calls did not raise advisory before correction')
        expect(h.records[finalValid + 1]?.delegationAdvisorySeen === false
          && h.records[finalValid + 1]?.delegationAdvisoryRepeatSeen === false,
        'native slim: valid slim_auto_delegate call did not clear the repetition advisory')
        details.cases = steps.map((step, index) => ({
          name: step.name,
          tool: step.tool,
          outcome: step.outcome,
          field: step.field ?? null,
          callId: state.callIds[index],
        }))
        details.checks = {
          modelSchemaChecked: true,
          normalizedRoleAndStringScopeStarted: true,
          legacySpawnAllBlankElided: true,
          hostSchemaRefusals: steps.filter(step => step.outcome === 'host-invalid').length,
          bodyStructuredRefusals: steps.filter(step => step.outcome === 'invalid').length,
          starts: starts.length,
          advisoryChangedPromptsAtThird: h.records[finalValid]?.delegationAdvisoryRepeatSeen === true,
          advisoryClearedByValid: h.records[finalValid + 1]?.delegationAdvisorySeen === false,
        }
        expect(unexpectedChildCalls.length === 0, 'native slim unexpected child calls: ' + JSON.stringify(unexpectedChildCalls))
      } finally {
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 2. Official PTC normal explicit spawn ──────────────────────────
    await scenario('ptc-normal', async (details) => {
      const sessionId = 'de-entry-ptc-normal-' + id
      usePtcWrapper = true // Real run_code behind the same get/getAll-only shape as Super Code.
      plannedPtc.add(sessionId)
      const handle = await createAgent(sessionId, 'ptc-normal')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const childMarker = 'DE_CHILD_PTC_NORMAL_' + id
      addChildPrompt(childMarker, 'DE_CHILD_DONE_PTC_NORMAL_' + id)
      const state = { outerCallId: null, innerId: null, hostDispatch: null, startEvent: null, outerEvent: null }
      const h = addHandler(sessionId, async function* ({ n, call }) {
        if (n === 0) {
          expect(call.tools.includes('run_code') && !call.tools.includes('orchestrator'),
            'ptc normal: first step tools = ' + JSON.stringify(call.tools))
          state.outerCallId = 'de-ptc-normal-outer-' + randomUUID()
          const args = { role: 'explorer', intent: 'spawn', prompt: childMarker, description: 'DE_PTC_NORMAL_' + id }
          const code = ['const r = await tools.orchestrator(' + JSON.stringify(args) + ')', 'inspect(r)'].join('\n')
          yield* emitToolCall(state.outerCallId, 'run_code', { code, description: 'delegation-entry probe PTC normal' })
          return
        }
        yield* emitText('DE_PARENT_FINAL_PTC_NORMAL_' + id)
      })
      try {
        const names = toolNamesFor(parent)
        expect(names.length === 1 && names[0] === 'run_code', 'ptc normal: visible root tools = ' + JSON.stringify(names))
        try {
          const bindings = ptcRegistry.bindings(parent).map(tool => tool.name)
          expect(bindings.includes('orchestrator'), 'ptc normal: official root has no orchestrator binding: ' + JSON.stringify(bindings))
        } catch (error) { failures.push('ptc normal bindings read: ' + errorMessage(error)) }
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const resultIndex = observed.results.length
        const startIndex = observed.starts.length
        followup(parent, 'DE_PARENT_PROMPT_PTC_NORMAL_' + id)
        await waitFor(() => h.calls >= 2, FLOW_TIMEOUT_MS, 'ptc normal: parent final model call')
        await idle(parent)
        const outerCallId = state.outerCallId
        const outerToolCall = sessionEventsSince(sessionId, eventIndex, 'tool/call')
          .find(event => event.data?.name === 'run_code' && event.data?.callId === outerCallId)
        expect(outerToolCall !== undefined, 'ptc normal: host run_code tool/call missing')
        const dispatchStarts = sessionEventsSince(sessionId, eventIndex, 'tool/ptc-dispatch-start')
          .filter(event => event.data?.name === 'orchestrator' && event.data?.rootCallId === outerCallId)
        const dispatches = sessionEventsSince(sessionId, eventIndex, 'tool/ptc-dispatch')
          .filter(event => event.data?.name === 'orchestrator' && event.data?.rootCallId === outerCallId)
        expect(dispatchStarts.length === 1, 'ptc normal: expected one PTC dispatch-start, got ' + dispatchStarts.length)
        expect(dispatches.length === 1, 'ptc normal: expected one PTC dispatch, got ' + dispatches.length)
        const innerId = dispatchStarts[0]?.data?.subCallId
        expect(typeof innerId === 'string' && innerId.length > 0 && innerId !== outerCallId, 'ptc normal: missing distinct inner subCallId')
        expect(dispatchStarts[0]?.data?.parentCallId === outerCallId && dispatchStarts[0]?.data?.rootCallId === outerCallId,
          'ptc normal: PTC start parent/root ids do not equal the host outer call id')
        expect(dispatches[0]?.data?.subCallId === innerId, 'ptc normal: PTC settle subCallId differs from its start')
        expect(dispatches[0]?.data?.isError === false, 'ptc normal: inner orchestrator dispatch was an error')
        const outerResultEvent = sessionEventsSince(sessionId, eventIndex, 'tool/result').find(event => eventMessageId(event) === outerCallId)
        expect(outerResultEvent !== undefined && outerResultEvent.data?.message?.isError !== true,
          'ptc normal: outer run_code did not settle successfully')
        checkEnteredCall(sessionId, innerId, outerCallId, 'ptc-inner', evIndex, startIndex)
        const records = evidenceFor(sessionId, innerId, evIndex)
        const sessionEvidence = observed.evidence.slice(evIndex).filter(record => record.sessionId === sessionId || record.sessionId === undefined)
        expect(sessionEvidence.some(record => record.type === 'entry.surface' && record.layer === 'ptc-inner' && record.state === 'own'),
          'ptc normal: wrapper failed to verify the official run_code binding')
        const observation = evidenceOfType(sessionEvidence, 'entry.observation', { rootCallId: outerCallId })
        expectCount(observation, 1, 'ptc normal entry.observation')
        if (observation[0] !== undefined) {
          expect(observation[0].state === 'called' && observation[0].layer === 'ptc-outer',
            'ptc normal entry.observation fields: ' + evidenceSummary(observation[0]))
          expect(observation[0].sessionId === sessionId, 'ptc normal entry.observation sessionId mismatch')
        }
        expect(evidenceOfType(records, 'entry.observed', { callId: outerCallId }).length === 0,
          'ptc normal: outer run_code was incorrectly recorded as an entered orchestrator call')
        expect(evidenceOfType(records, 'dispatch.requested', { callId: outerCallId }).length === 0,
          'ptc normal: outer run_code was incorrectly treated as a dispatch request')
        const innerHostResult = hostResultOf(sessionId, innerId)
        expect(innerHostResult !== undefined && innerHostResult.nested === true, 'ptc normal: no nested tools/result record for the inner call')
        expect(innerHostResult?.value?.status === 'completed', 'ptc normal: inner orchestrator did not return completed')
        details.outerCallId = outerCallId
        details.innerCallId = innerId
        details.hostSubCallId = dispatchStarts[0]?.data?.subCallId
        details.checks = {
          oneRequested: evidenceOfType(records, 'dispatch.requested', { callId: innerId }).length,
          oneStart: startsForParent(sessionId, startIndex).length,
          oneInnerDispatchStart: dispatchStarts.length,
          outerSuccessIsNotStart: true,
          outerResultIsError: outerResultEvent?.data?.message?.isError === true,
        }
        expect(unexpectedChildCalls.length === 0, 'ptc normal unexpected child calls: ' + JSON.stringify(unexpectedChildCalls))
        if (h.records.length < 2) failures.push('ptc normal: parent model did not continue after outer result')
      } finally {
        usePtcWrapper = false
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 2b. PTC slim_auto_delegate inner binding: schema, normalization, refusals, advisory ──
    await scenario('ptc-slim-delegate', async (details) => {
      const sessionId = 'de-entry-ptc-slim-' + id
      plannedPtc.add(sessionId)
      usePtcWrapper = true
      const handle = await createAgent(sessionId, 'ptc-slim')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const childMarkerSlim = 'DE_CHILD_PTC_SLIM_VALID_' + id
      const childMarkerLegacy = 'DE_CHILD_PTC_SPAWN_ELIDED_' + id
      const childMarkerFinal = 'DE_CHILD_PTC_SLIM_FINAL_' + id
      const invalidPrompt = 'DE_PTC_SLIM_INVALID_PROMPT_' + id
      addChildPrompt(childMarkerSlim, 'DE_CHILD_DONE_PTC_SLIM_' + id)
      addChildPrompt(childMarkerLegacy, 'DE_CHILD_DONE_PTC_SPAWN_ELIDED_' + id)
      addChildPrompt(childMarkerFinal, 'DE_CHILD_DONE_PTC_SLIM_FINAL_' + id)
      forbiddenChildMarkers.push(invalidPrompt)
      const steps = [
        {
          name: 'slim-normalized-string-scope', tool: 'slim_auto_delegate', outcome: 'spawn', entryName: 'slim_auto_delegate',
          args: { role: '  FiXeR  ', prompt: childMarkerSlim, scope: 'src/ptc-slim.js' },
          childReply: 'DE_CHILD_DONE_PTC_SLIM_' + id,
        },
        { name: 'slim-missing-role', tool: 'slim_auto_delegate', outcome: 'host-invalid', schemaField: 'role', args: { prompt: invalidPrompt } },
        { name: 'slim-missing-prompt', tool: 'slim_auto_delegate', outcome: 'host-invalid', schemaField: 'prompt', args: { role: 'explorer' } },
        { name: 'slim-scope-number', tool: 'slim_auto_delegate', outcome: 'host-invalid', schemaField: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: 42 } },
        { name: 'slim-scope-array-nonstring', tool: 'slim_auto_delegate', outcome: 'host-invalid', schemaField: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: ['src/ok.js', 7] } },
        { name: 'slim-scope-null', tool: 'slim_auto_delegate', outcome: 'host-invalid', schemaField: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: null } },
        { name: 'slim-missing-write-scope', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt } },
        { name: 'slim-scope-glob-string', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: 'src/*.js' } },
        { name: 'slim-scope-glob-array', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: ['src/ok.js', 'src/[ab].js'] } },
        { name: 'slim-scope-multiline-string', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: 'src/a.js\nsrc/b.js' } },
        { name: 'slim-scope-nul-string', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: 'src/a.js' + String.fromCharCode(0) + 'x' } },
        { name: 'slim-scope-surrounding-whitespace', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: '  src/a.js  ' } },
        { name: 'slim-scope-blank-string', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: '   ' } },
        { name: 'slim-scope-empty-array', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: [] } },
        { name: 'slim-scope-blank-entry', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'scope', args: { role: 'fixer', prompt: invalidPrompt, scope: ['src/ok.js', '   '] } },
        { name: 'slim-blank-role', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'role', args: { role: '   ', prompt: invalidPrompt } },
        { name: 'slim-blank-prompt', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'prompt', args: { role: 'explorer', prompt: '   ' } },
        { name: 'slim-legacy-childId', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'childId', args: { role: 'explorer', prompt: invalidPrompt, childId: 'not-a-child' } },
        { name: 'slim-legacy-pipeline', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'pipeline', args: { role: 'explorer', prompt: invalidPrompt, pipeline: [{ role: 'explorer', prompt: invalidPrompt }] } },
        { name: 'slim-legacy-intent', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'intent', args: { role: 'explorer', prompt: invalidPrompt, intent: 'spawn' } },
        { name: 'slim-legacy-replaceMessageId', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'replaceMessageId', args: { role: 'explorer', prompt: invalidPrompt, replaceMessageId: 'pending-message' } },
        { name: 'slim-legacy-waitMode', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'waitMode', args: { role: 'explorer', prompt: invalidPrompt, waitMode: 'background' } },
        { name: 'slim-legacy-inheritContext', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'inheritContext', args: { role: 'explorer', prompt: invalidPrompt, inheritContext: false } },
        { name: 'slim-legacy-description', tool: 'slim_auto_delegate', outcome: 'invalid', entryName: 'slim_auto_delegate', field: 'description', args: { role: 'explorer', prompt: invalidPrompt, description: 'legacy label' } },
        {
          name: 'legacy-spawn-elides-all-blank-placeholders', tool: 'orchestrator', outcome: 'spawn',
          args: { role: 'explorer', intent: 'spawn', prompt: childMarkerLegacy, childId: '   ', replaceMessageId: '\t', pipeline: [] },
          childReply: 'DE_CHILD_DONE_PTC_SPAWN_ELIDED_' + id,
        },
        { name: 'legacy-spawn-nonempty-childId', tool: 'orchestrator', outcome: 'invalid', field: 'childId', args: { role: 'explorer', intent: 'spawn', prompt: invalidPrompt, childId: 'not-a-child' } },
        { name: 'legacy-spawn-nonempty-pipeline', tool: 'orchestrator', outcome: 'invalid', field: 'pipeline', args: { role: 'explorer', intent: 'spawn', prompt: invalidPrompt, pipeline: [{ role: 'explorer', prompt: invalidPrompt }] } },
      ]
      const suiteProgram = steps.map((step, index) => [
        'try {',
        '  const result' + index + ' = await tools.' + step.tool + '(' + JSON.stringify(step.args) + ')',
        '  inspect({ case: ' + JSON.stringify(step.name) + ', value: result' + index + ' })',
        '} catch (error) {',
        '  inspect({ case: ' + JSON.stringify(step.name) + ', error: String(error) })',
        '}',
      ].join('\n')).join('\n')
      const advisoryProgram = ['ONE', 'TWO', 'THREE'].map((part, index) => {
        const args = { role: 'explorer', prompt: 'DE_PTC_ADVISORY_' + part + '_' + id, intent: 'spawn' }
        return [
          'try {',
          '  const advisory' + index + ' = await tools.slim_auto_delegate(' + JSON.stringify(args) + ')',
          '  inspect(advisory' + index + ')',
          '} catch (error) {',
          '  inspect(String(error))',
          '}',
        ].join('\n')
      }).join('\n')
      const finalArgs = { role: 'explorer', prompt: childMarkerFinal }
      const finalProgram = [
        'const finalValue = await tools.slim_auto_delegate(' + JSON.stringify(finalArgs) + ')',
        'inspect(finalValue)',
      ].join('\n')
      const state = { outerCallIds: [], programCodes: [] }
      const h = addHandler(sessionId, async function* ({ n, call, options }) {
        if (n === 0) {
          expect(call.tools.length === 1 && call.tools[0] === 'run_code', 'ptc slim: real model tools are not PTC-only: ' + JSON.stringify(call.tools))
          const systemText = options.messages.filter(message => message.role === 'system')
            .map(message => contentText(message.content)).join('\n')
          checkSlimDelegateSdk(systemText, 'ptc slim')
          state.programCodes.push(suiteProgram)
          state.outerCallIds.push('de-ptc-slim-suite-' + randomUUID())
          yield* emitToolCall(state.outerCallIds[0], 'run_code', { code: suiteProgram, description: 'delegation-entry PTC slim suite' })
          return
        }
        if (n === 1) {
          state.programCodes.push(advisoryProgram)
          state.outerCallIds.push('de-ptc-slim-advisory-' + randomUUID())
          yield* emitToolCall(state.outerCallIds[1], 'run_code', { code: advisoryProgram, description: 'delegation-entry PTC slim advisory' })
          return
        }
        if (n === 2) {
          state.programCodes.push(finalProgram)
          state.outerCallIds.push('de-ptc-slim-final-' + randomUUID())
          yield* emitToolCall(state.outerCallIds[2], 'run_code', { code: finalProgram, description: 'delegation-entry PTC slim final' })
          return
        }
        yield* emitText('DE_PARENT_FINAL_PTC_SLIM_' + id + '_' + n)
      })
      try {
        const names = toolNamesFor(parent)
        expect(names.length === 1 && names[0] === 'run_code', 'ptc slim: visible root tools = ' + JSON.stringify(names))
        try {
          const bindings = ptcRegistry.bindings(parent).map(tool => tool.name)
          expect(bindings.includes('orchestrator') && bindings.includes('slim_auto_delegate'),
            'ptc slim: official root lacks orchestrator/slim_auto_delegate binding: ' + JSON.stringify(bindings))
        } catch (error) { failures.push('ptc slim bindings read: ' + errorMessage(error)) }
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const startIndex = observed.starts.length
        const createdIndex = observed.created.length
        followup(parent, 'DE_PARENT_PROMPT_PTC_SLIM_' + id)
        await waitFor(() => h.calls >= 4, FLOW_TIMEOUT_MS, 'ptc slim: final model call')
        await idle(parent)
        const outerIds = state.outerCallIds
        expect(outerIds.length === 3 && typeof h.records[3] === 'object', 'ptc slim: outer call sequence incomplete')
        const suiteOuter = outerIds[0]
        const advisoryOuter = outerIds[1]
        const finalOuter = outerIds[2]
        const eventsForOuter = (name, root) => sessionEventsSince(sessionId, eventIndex, name)
          .filter(event => event.data?.rootCallId === root && event.data?.name === 'slim_auto_delegate' || event.data?.rootCallId === root && event.data?.name === 'orchestrator')
        const suiteStarts = eventsForOuter('tool/ptc-dispatch-start', suiteOuter)
        const suiteSettles = eventsForOuter('tool/ptc-dispatch', suiteOuter)
        expectCount(suiteStarts, steps.length, 'ptc slim suite inner dispatch-start')
        expectCount(suiteSettles, steps.length, 'ptc slim suite inner dispatch settle')
        const innerIds = suiteStarts.map(event => event.data?.subCallId)
        expect(new Set(innerIds).size === steps.length
          && innerIds.every(value => typeof value === 'string' && value.length > 0 && value !== suiteOuter),
        'ptc slim: suite inner ids are missing or not distinct: ' + JSON.stringify(innerIds))
        expect(suiteStarts.every(event => event.data?.parentCallId === suiteOuter && event.data?.rootCallId === suiteOuter),
          'ptc slim: suite inner dispatch parent/root ids do not match host outer id')
        expect(suiteSettles.every(event => innerIds.includes(event.data?.subCallId)),
          'ptc slim: suite settle subCallIds do not match dispatch-start ids')
        let expectedStarts = 0
        for (let index = 0; index < steps.length; index += 1) {
          const step = steps[index]
          const innerId = innerIds[index]
          const label = 'ptc slim ' + step.name
          const host = hostResultOf(sessionId, innerId)
          const settle = suiteSettles.find(event => event.data?.subCallId === innerId)
          expect(suiteStarts[index]?.data?.name === step.tool, label + ': inner dispatch name = ' + String(suiteStarts[index]?.data?.name))
          if (step.outcome === 'host-invalid') {
            expect(host !== undefined && host.isError === true && host.errorCode === 'INVALID_ARGS',
              label + ': expected inner host schema INVALID_ARGS, got ' + JSON.stringify({
                isError: host?.isError, errorCode: host?.errorCode, errorMessage: host?.errorMessage, value: host?.value,
              }))
            const refusalText = String(host?.errorMessage ?? '') + '\n' + String(host?.contentText ?? '')
            expect(refusalText.includes(step.schemaField), label + ': inner host schema refusal did not identify ' + step.schemaField + ': ' + refusalText.slice(0, 600))
            expect(settle?.data?.isError === true && contentText(settle?.data?.content).includes(step.schemaField),
              label + ': caught inner schema refusal did not preserve host error/field')
            const records = evidenceFor(sessionId, innerId, evIndex)
            expect(evidenceOfType(records, 'entry.observed', { callId: innerId }).length === 0,
              label + ': inner host schema refusal entered the plugin tool body')
            expect(evidenceOfType(records, 'dispatch.requested', { callId: innerId }).length === 0,
              label + ': inner host schema refusal produced dispatch.requested')
            continue
          }
          if (step.outcome === 'invalid') {
            checkStructuredInvalid(sessionId, innerId, step.field, label, {
              rootCallId: suiteOuter, layer: 'ptc-inner', evidenceSince: evIndex, startSince: startIndex,
              ...(step.entryName === undefined ? {} : { entryName: step.entryName }),
            })
            expect(settle?.data?.isError === false
              && contentText(settle?.data?.content).includes('Delegation failed (INVALID_ARGUMENT)')
              && contentText(settle?.data?.content).includes('Field: ' + step.field),
            label + ': inner dispatch settle lost structured refusal content')
            continue
          }
          expect(host?.isError === false && host?.value?.status === 'completed'
            && typeof host?.value?.childId === 'string' && host.value.childId.length > 0,
          label + ': successful inner spawn did not return a completed real child: ' + JSON.stringify({
            isError: host?.isError, value: host?.value, errorCode: host?.errorCode,
          }))
          expect(String(host?.contentText ?? '').includes(step.childReply), label + ': inner child completion missing from result')
          checkEnteredCall(sessionId, innerId, suiteOuter, 'ptc-inner', evIndex, startIndex + expectedStarts, {
            startLimit: 1,
            ...(step.entryName === undefined ? {} : { entryName: step.entryName }),
          })
          expectedStarts += 1
        }
        const suiteOuterEvent = sessionEventsSince(sessionId, eventIndex, 'tool/result').find(event => eventMessageId(event) === suiteOuter)
        expect(suiteOuterEvent !== undefined && suiteOuterEvent.data?.message?.isError !== true,
          'ptc slim: caught suite did not let outer run_code succeed')
        const advisoryStarts = eventsForOuter('tool/ptc-dispatch-start', advisoryOuter)
        const advisorySettles = eventsForOuter('tool/ptc-dispatch', advisoryOuter)
        expectCount(advisoryStarts, 3, 'ptc slim advisory inner dispatch-start')
        expectCount(advisorySettles, 3, 'ptc slim advisory inner dispatch settle')
        for (let index = 0; index < advisoryStarts.length; index += 1) {
          const start = advisoryStarts[index]
          const innerId = start?.data?.subCallId
          expect(start?.data?.name === 'slim_auto_delegate' && typeof innerId === 'string' && innerId.length > 0 && innerId !== advisoryOuter,
            'ptc slim advisory: invalid inner dispatch identity mismatch')
          checkStructuredInvalid(sessionId, innerId, 'intent', 'ptc slim advisory #' + (index + 1), {
            rootCallId: advisoryOuter, layer: 'ptc-inner', evidenceSince: evIndex, startSince: startIndex,
            entryName: 'slim_auto_delegate',
          })
        }
        const advisoryOuterEvent = sessionEventsSince(sessionId, eventIndex, 'tool/result').find(event => eventMessageId(event) === advisoryOuter)
        expect(advisoryOuterEvent !== undefined && advisoryOuterEvent.data?.message?.isError !== true,
          'ptc slim: advisory outer run_code did not settle successfully')
        expect(h.records[1]?.delegationAdvisorySeen === false
          && h.records[1]?.delegationAdvisoryRepeatSeen === false,
        'ptc slim: advisory appeared before three changed-prompt same-shape inner refusals')
        expect(h.records[2]?.delegationAdvisorySeen === true && h.records[2]?.delegationAdvisoryRepeatSeen === true,
          'ptc slim: three changed-prompt same-shape inner refusals did not raise advisory for next model step')
        expect(h.records[3]?.delegationAdvisorySeen === false && h.records[3]?.delegationAdvisoryRepeatSeen === false,
          'ptc slim: valid inner slim_auto_delegate call did not clear advisory before next outer step')
        const finalStarts = eventsForOuter('tool/ptc-dispatch-start', finalOuter)
        const finalSettles = eventsForOuter('tool/ptc-dispatch', finalOuter)
        expectCount(finalStarts, 1, 'ptc slim final inner dispatch-start')
        expectCount(finalSettles, 1, 'ptc slim final inner dispatch settle')
        const finalInnerId = finalStarts[0]?.data?.subCallId
        expect(finalStarts[0]?.data?.name === 'slim_auto_delegate' && finalStarts[0]?.data?.parentCallId === finalOuter
          && finalStarts[0]?.data?.rootCallId === finalOuter
          && typeof finalInnerId === 'string' && finalInnerId.length > 0 && finalInnerId !== finalOuter,
        'ptc slim final: inner dispatch identity mismatch')
        expect(finalSettles[0]?.data?.subCallId === finalInnerId && finalSettles[0]?.data?.isError === false,
          'ptc slim final: inner dispatch settle mismatch')
        const finalHost = hostResultOf(sessionId, finalInnerId)
        expect(finalHost?.isError === false && finalHost?.value?.status === 'completed'
          && String(finalHost?.contentText ?? '').includes('DE_CHILD_DONE_PTC_SLIM_FINAL_' + id),
        'ptc slim final: completed child result missing')
        checkEnteredCall(sessionId, finalInnerId, finalOuter, 'ptc-inner', evIndex, startIndex + expectedStarts, {
          startLimit: 1, entryName: 'slim_auto_delegate',
        })
        expectedStarts += 1
        const finalOuterEvent = sessionEventsSince(sessionId, eventIndex, 'tool/result').find(event => eventMessageId(event) === finalOuter)
        expect(finalOuterEvent !== undefined && finalOuterEvent.data?.message?.isError !== true,
          'ptc slim final: outer run_code did not settle successfully')
        expect(startsForParent(sessionId, startIndex).length === expectedStarts,
          'ptc slim: total starts = ' + startsForParent(sessionId, startIndex).length + ', expected ' + expectedStarts)
        expect(expectedStarts === 3, 'ptc slim: expected three successful child starts, got ' + expectedStarts)
        expect(observed.created.slice(createdIndex).filter(item => item.parentSession === sessionId).length === expectedStarts,
          'ptc slim: child agent creation count differs from successful starts')
        expect(observed.evidence.slice(evIndex).filter(record => record.type === 'dispatch.requested'
          && record.sessionId === sessionId).length === expectedStarts,
        'ptc slim: dispatch.requested count differs from successful starts')
        expect(observed.evidence.slice(evIndex).some(record => record.type === 'entry.surface'
          && record.layer === 'ptc-inner' && record.state === 'own' && record.entryName === 'slim_auto_delegate'),
        'ptc slim: no owned ptc-inner entry.surface proof labelled slim_auto_delegate')
        details.outerCallIds = outerIds
        details.innerCallIds = innerIds
        details.advisoryInnerCallIds = advisoryStarts.map(event => event.data?.subCallId)
        details.finalInnerCallId = finalInnerId
        details.cases = steps.map((step, index) => ({
          name: step.name,
          tool: step.tool,
          outcome: step.outcome,
          field: step.field ?? null,
          innerCallId: innerIds[index],
        }))
        details.checks = {
          modelSdkChecked: true,
          normalizedRoleAndStringScopeStarted: true,
          legacySpawnAllBlankElided: true,
          hostSchemaRefusals: steps.filter(step => step.outcome === 'host-invalid').length,
          bodyStructuredRefusals: steps.filter(step => step.outcome === 'invalid').length + advisoryStarts.length,
          starts: startsForParent(sessionId, startIndex).length,
          advisoryChangedPromptsAtThird: h.records[2]?.delegationAdvisoryRepeatSeen === true,
          advisoryClearedByValid: h.records[3]?.delegationAdvisorySeen === false,
        }
        expect(unexpectedChildCalls.length === 0, 'ptc slim unexpected child calls: ' + JSON.stringify(unexpectedChildCalls))
      } finally {
        usePtcWrapper = false
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 3. Native P2 historical placeholders then minimal correction ───
    await scenario('native-p2', async (details) => {
      const sessionId = 'de-entry-native-p2-' + id
      const handle = await createAgent(sessionId, 'native-p2')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const childMarker = 'DE_CHILD_NATIVE_P2_' + id
      const invalidPrompt = 'DE_INVALID_PROMPT_MUST_NOT_START_' + id
      addChildPrompt(childMarker, 'DE_CHILD_DONE_NATIVE_P2_' + id)
      forbiddenChildMarkers.push(invalidPrompt)
      const malformed = [
        { args: { childId: '', pipeline: [], description: 'DE_NATIVE_P2_INVALID_' + id, scope: [], inheritContext: false }, field: 'childId', action: 'omit both childId and pipeline' },
        { args: { pipeline: [] }, field: 'pipeline', action: 'Omit pipeline' },
        { args: { intent: 'continue' }, field: 'childId', action: 'Keep intent "continue"' },
      ]
      const state = { invalidCallIds: [], validCallId: null }
      const h = addHandler(sessionId, async function* ({ n, call, options }) {
        if (n === 0) {
          const schema = options.tools.find(tool => tool.name === 'orchestrator')
          expect(schema?.description?.includes('Minimal ordinary first dispatch') === true, 'native p2: model schema did not advertise the minimum')
          expect(schema?.parameters?.properties?.childId !== undefined && schema?.parameters?.properties?.pipeline !== undefined
            && !schema.parameters.required?.some(name => name === 'childId' || name === 'pipeline'), 'native p2: placeholders were not optional in model schema')
        }
        if (n === 1) {
          expect(call.delegationAdvisorySeen === true && call.delegationAdvisoryRepeatSeen === false, 'native p2: first refusal must advise correction before any repeated invalid result')
          expect(call.messages.includes('Do not resend the same invalid input, even with a rewritten prompt.'), 'native p2: first feedback did not advise correcting inputs before trying again')
        }
        if (n < malformed.length) {
          const callId = 'de-native-p2-invalid-' + randomUUID()
          state.invalidCallIds.push(callId)
          yield* emitToolCall(callId, 'orchestrator', { role: 'explorer', prompt: invalidPrompt, ...malformed[n].args })
          return
        }
        if (n === malformed.length) {
          state.validCallId = 'de-native-p2-valid-' + randomUUID()
          yield* emitToolCall(state.validCallId, 'orchestrator', { role: 'explorer', prompt: childMarker })
          return
        }
        yield* emitText('DE_PARENT_FINAL_NATIVE_P2_' + id)
      })
      try {
        await waitFor(() => getTool(parent, 'orchestrator') !== undefined, SETTLE_TIMEOUT_MS, 'native p2 orchestrator registration')
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const startIndex = observed.starts.length
        followup(parent, 'DE_PARENT_PROMPT_NATIVE_P2_' + id)
        await waitFor(() => h.calls >= malformed.length + 2, FLOW_TIMEOUT_MS, 'native p2: parent final model call')
        await idle(parent)
        const validId = state.validCallId
        details.invalid = state.invalidCallIds.map((invalidId, n) => {
          const { field, action } = malformed[n]
          const invalidHost = hostResultOf(sessionId, invalidId)
          const value = invalidHost?.value
          expect(invalidHost?.isError === false && value?.status === 'failed' && value?.code === 'INVALID_ARGUMENT'
            && value?.field === field && value?.nextAction?.includes(action)
            && value?.nextAction?.includes('Do not resend this request unchanged.') && value.taskId === undefined && value.childId === undefined,
          'native p2: invalid result contract mismatch: ' + JSON.stringify(value))
          const rendered = sessionEventText(sessionEventsSince(sessionId, eventIndex, 'tool/result').find(event => eventMessageId(event) === invalidId))
          expect(rendered.includes('Delegation failed (INVALID_ARGUMENT)') && rendered.includes('Field: ' + field)
            && rendered.includes('Next action: ' + String(value?.nextAction)), 'native p2: invalid rendered result lacks code/field/nextAction')
          checkEnteredCall(sessionId, invalidId, invalidId, 'native', evIndex, startIndex, { requireNotDispatched: true })
          return { code: value?.code, field: value?.field, nextAction: typeof value?.nextAction === 'string' }
        })
        expect(details.invalid.length === malformed.length, 'native p2: expected all distinct invalid cases to execute once')
        checkEnteredCall(sessionId, validId, validId, 'native', evIndex, startIndex)
        expect(startsForParent(sessionId, startIndex).length === 1, 'native p2: expected exactly one start after correction')
        expect(evidenceOfType(evidenceFor(sessionId, validId, evIndex), 'dispatch.requested', { callId: validId }).length === 1,
          'native p2: valid call did not produce exactly one request')
        expect(observed.ends.filter(info => info.parentSessionId === sessionId).length <= 1,
          'native p2: unexpected extra child end count')
        details.checks = { invalidStarts: 0, starts: startsForParent(sessionId, startIndex).length, modelCallCount: h.calls, firstInvalidAdvisory: h.records[1]?.delegationAdvisorySeen === true, minimalOnlyRoleAndPrompt: true }
        expect(unexpectedChildCalls.length === 0, 'native p2 unexpected child calls: ' + JSON.stringify(unexpectedChildCalls))
      } finally {
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 4. PTC P2 + multiple inner ids + caught host guard rejection ───
    await scenario('ptc-p2-multi-caught-guard', async (details) => {
      const sessionId = 'de-entry-ptc-p2-' + id
      plannedPtc.add(sessionId)
      const handle = await createAgent(sessionId, 'ptc-p2')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const childMarker = 'DE_CHILD_PTC_P2_' + id
      const invalidPrompt = 'DE_INVALID_PTC_PROMPT_MUST_NOT_START_' + id
      const guardPrompt = 'DE_GUARD_PROMPT_MUST_NOT_START_' + id
      const guardDescription = 'DE_GUARD_DESCRIPTION_' + id
      addChildPrompt(childMarker, 'DE_CHILD_DONE_PTC_P2_' + id)
      forbiddenChildMarkers.push(invalidPrompt, guardPrompt)
      const malformed = [
        { args: { childId: '', pipeline: [], description: 'DE_PTC_P2_INVALID_' + id, scope: [], inheritContext: false }, field: 'childId', action: 'omit both childId and pipeline' },
        { args: { pipeline: [] }, field: 'pipeline', action: 'Omit pipeline' },
        { args: { intent: 'continue' }, field: 'childId', action: 'Keep intent "continue"' },
      ]
      const state = { outerCallId: null, innerIds: [], programCode: '' }
      let guardOff
      const h = addHandler(sessionId, async function* ({ n, call, options }) {
        if (n === 0) {
          expect(call.tools.length === 1 && call.tools[0] === 'run_code', 'ptc p2: tools not PTC-only: ' + JSON.stringify(call.tools))
          state.outerCallId = 'de-ptc-p2-outer-' + randomUUID()
          const guardArgs = { role: 'explorer', intent: 'spawn', prompt: guardPrompt, description: guardDescription }
          // AgentLoop sends the SDK in system message content, not a top-level
          // system string. `call.prompt` JSON-escapes its line breaks.
          const systemText = options.messages.filter(message => message.role === 'system')
            .map(message => contentText(message.content)).join('\n')
          const binding = systemText.match(/^  orchestrator: \{([\s\S]*?)^  \}(?: & Record<string, JsonValue>)?;/m)?.[1] ?? ''
          expect(binding.includes('childId?: string;') && binding.includes('pipeline?:'), 'ptc p2: actual SDK did not declare optional childId and pipeline')
          expect(systemText.includes('Minimal ordinary first dispatch'), 'ptc p2: model prompt lacked minimal dispatch guidance')
          const validArgs = { role: 'explorer', prompt: childMarker }
          const lines = [
            "let guardState = 'not-caught'",
            'try {',
            '  await tools.orchestrator(' + JSON.stringify(guardArgs) + ')',
            '} catch (error) {',
            "  guardState = 'caught'",
            '}',
            'inspect({ guardState })',
            ...malformed.flatMap(({ args }, n) => [
              'const invalid' + n + ' = await tools.orchestrator(' + JSON.stringify({ role: 'explorer', prompt: invalidPrompt, ...args }) + ')',
              'inspect(invalid' + n + ')',
            ]),
            'const valid = await tools.orchestrator(' + JSON.stringify(validArgs) + ')',
            'inspect(valid)',
          ]
          state.programCode = lines.join('\n')
          yield* emitToolCall(state.outerCallId, 'run_code', { code: state.programCode, description: 'delegation-entry PTC P2 multi/caught' })
          return
        }
        yield* emitText('DE_PARENT_FINAL_PTC_P2_' + id)
      })
      try {
        guardOff = ctx.tools.guard((exec) => {
          try {
            if (exec?.name !== 'orchestrator') return undefined
            if (exec?.agent?.session?.id !== sessionId) return undefined
            if (exec?.arguments?.description !== guardDescription) return undefined
            return GUARD_MESSAGE
          } catch {
            return undefined
          }
        })
        expect(typeof guardOff === 'function', 'ptc p2: host guard disposer unavailable')
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const startIndex = observed.starts.length
        followup(parent, 'DE_PARENT_PROMPT_PTC_P2_' + id)
        await waitFor(() => h.calls >= 2, FLOW_TIMEOUT_MS, 'ptc p2: parent final model call')
        await idle(parent)
        const outerCallId = state.outerCallId
        const outerResultEvent = sessionEventsSince(sessionId, eventIndex, 'tool/result').find(event => eventMessageId(event) === outerCallId)
        expect(outerResultEvent !== undefined, 'ptc p2: outer run_code tool/result missing')
        expect(outerResultEvent?.data?.message?.isError !== true, 'ptc p2: outer run_code failed even though program catches the rejection')
        const starts = sessionEventsSince(sessionId, eventIndex, 'tool/ptc-dispatch-start')
          .filter(event => event.data?.name === 'orchestrator' && event.data?.rootCallId === outerCallId)
        const settles = sessionEventsSince(sessionId, eventIndex, 'tool/ptc-dispatch')
          .filter(event => event.data?.name === 'orchestrator' && event.data?.rootCallId === outerCallId)
        const expectedInner = malformed.length + 2
        expect(starts.length === expectedInner, 'ptc p2: unexpected inner dispatch start count ' + starts.length)
        expect(settles.length === expectedInner, 'ptc p2: unexpected inner dispatch settle count ' + settles.length)
        const innerIds = starts.map(event => event.data?.subCallId)
        expect(new Set(innerIds).size === expectedInner && innerIds.every(value => typeof value === 'string' && value.length > 0 && value !== outerCallId),
          'ptc p2: inner ids are missing/distinctness violated: ' + JSON.stringify(innerIds))
        state.innerIds = innerIds
        const guardId = innerIds[0]
        const validId = innerIds[expectedInner - 1]
        const invalidIds = innerIds.slice(1, expectedInner - 1)
        if (guardId !== undefined) {
          const guardHost = hostResultOf(sessionId, guardId)
          expect(guardHost !== undefined && guardHost.isError === true, 'ptc p2: guarded host result missing or not an error')
          expect(guardHost?.errorMessage === GUARD_MESSAGE, 'ptc p2: guard host error message was not the probe guard reason')
          expect(guardHost?.errorCode === null || guardHost?.errorCode === undefined
            || (typeof guardHost.errorCode === 'string' && guardHost.errorCode !== 'APPROVAL_REJECTED'),
          'ptc p2: guard should not fabricate a structured approval code: ' + String(guardHost?.errorCode))
          const guardRecords = evidenceFor(sessionId, guardId, evIndex)
          expect(evidenceOfType(guardRecords, 'entry.observed', { callId: guardId }).length === 0,
            'ptc p2: guarded call incorrectly entered the orchestrator body')
          const guardResult = evidenceOfType(guardRecords, 'entry.result', { callId: guardId })
          expectCount(guardResult, 1, 'ptc p2 guarded entry.result')
          if (guardResult[0] !== undefined) {
            // The plugin's closed structured-code whitelist cannot label an
            // unstructured guard denial as blocked; the host proof stays in the
            // session/tool result, never invented by the evidence channel.
            expect(guardResult[0].layer === 'ptc-inner' && guardResult[0].rootCallId === outerCallId,
              'ptc p2: guarded entry.result layer/root mismatch: ' + evidenceSummary(guardResult[0]))
            expect(guardResult[0].state === 'unknown',
              'ptc p2: unclassified guard denial must remain unknown, not returned/failed/blocked: ' + evidenceSummary(guardResult[0]))
          }
          expect(evidenceOfType(guardRecords, 'dispatch.requested', { callId: guardId }).length === 0,
            'ptc p2: guarded call produced a dispatch request')
        }
        details.invalid = invalidIds.map((invalidId, n) => {
          const { field, action } = malformed[n]
          const invalidHost = hostResultOf(sessionId, invalidId)
          const value = invalidHost?.value
          expect(invalidHost?.isError === false && value?.status === 'failed' && value?.code === 'INVALID_ARGUMENT'
            && value?.field === field && value?.nextAction?.includes(action)
            && value?.nextAction?.includes('Do not resend this request unchanged.') && value.taskId === undefined && value.childId === undefined,
          'ptc p2: invalid inner result contract mismatch: ' + JSON.stringify(value))
          checkEnteredCall(sessionId, invalidId, outerCallId, 'ptc-inner', evIndex, startIndex, { requireNotDispatched: true })
          const settle = settles.find(event => event.data?.subCallId === invalidId)
          const rendered = contentText(settle?.data?.content)
          expect(rendered.includes('Delegation failed (INVALID_ARGUMENT)') && rendered.includes('Field: ' + field)
            && rendered.includes('Next action: ' + String(value?.nextAction)), 'ptc p2: inner dispatch content lacks code/field/nextAction')
          return { code: value?.code, field: value?.field, nextAction: typeof value?.nextAction === 'string' }
        })
        if (validId !== undefined) {
          checkEnteredCall(sessionId, validId, outerCallId, 'ptc-inner', evIndex, startIndex)
          const validRecords = evidenceFor(sessionId, validId, evIndex)
          expect(evidenceOfType(validRecords, 'dispatch.requested', { callId: validId }).length === 1,
            'ptc p2: corrected call did not produce exactly one request')
          expect(validRecords.filter(record => record.type === 'dispatch.requested').length === 1,
            'ptc p2: more than one dispatch request exists in this PTC flow')
        }
        const records = observed.evidence.slice(evIndex)
        const p2SessionEvidence = observed.evidence.slice(evIndex).filter(record => record.sessionId === sessionId || record.sessionId === undefined)
        const outerObservation = evidenceOfType(p2SessionEvidence, 'entry.observation', { rootCallId: outerCallId })
        expectCount(outerObservation, 1, 'ptc p2 entry.observation')
        if (outerObservation[0] !== undefined) {
          expect(outerObservation[0].state === 'called' && outerObservation[0].layer === 'ptc-outer',
            'ptc p2 entry.observation fields: ' + evidenceSummary(outerObservation[0]))
        }
        expect(evidenceOfType(p2SessionEvidence, 'entry.observed', { callId: outerCallId }).length === 0,
          'ptc p2: outer call id was recorded as entered')
        expect(startsForParent(sessionId, startIndex).length === 1, 'ptc p2: expected one real start after invalid/guard')
        const nextAfterOuter = h.records[1]
        const pendingGuardFeedbackSeen = nextAfterOuter?.delegationContextNonEmpty === true
        expect(pendingGuardFeedbackSeen === false,
          'ptc p2: caught guard non-entry feedback was not cleared by the changed valid call in the same outer')
        details.innerCallIds = innerIds
        details.checks = {
          innerDispatchStarts: starts.length,
          innerDistinctIds: new Set(innerIds).size,
          outerSuccess: true,
          starts: startsForParent(sessionId, startIndex).length,
          oneDispatchRequestedInFlow: records.filter(record => record.type === 'dispatch.requested').length,
          guardEvidenceState: guardId === undefined ? null : evidenceOfType(evidenceFor(sessionId, guardId, evIndex), 'entry.result')[0]?.state ?? null,
          caughtRejection: true,
          nextStepSawClearedGuardFeedback: pendingGuardFeedbackSeen === false,
          minimalOnlyRoleAndPrompt: true,
        }
        expect(unexpectedChildCalls.length === 0, 'ptc p2 unexpected child calls: ' + JSON.stringify(unexpectedChildCalls))
      } finally {
        if (typeof guardOff === 'function') {
          try { guardOff() } catch (error) { failures.push('ptc p2 guard dispose: ' + errorMessage(error)) }
        }
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 5. PTC effective binding missing (safe fixture on the official root) ──
    await scenario('ptc-missing-binding-fixture', async (details) => {
      const sessionId = 'de-entry-ptc-missing-' + id
      plannedPtc.add(sessionId)
      const handle = await createAgent(sessionId, 'ptc-missing')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const marker = 'DE_MISSING_BINDING_ABSENT_' + id
      const state = { outerCallId: null }
      const h = addHandler(sessionId, async function* ({ n, call }) {
        if (n === 0) {
          expect(call.tools.length === 1 && call.tools[0] === 'run_code', 'ptc missing: tools not PTC-only')
          state.outerCallId = 'de-ptc-missing-outer-' + randomUUID()
          const lines = [
            "let bindingState = 'present'",
            'try {',
            "  if (tools['orchestrator'] === undefined) bindingState = 'absent'",
            '} catch (error) {',
            "  bindingState = 'absent-threw'",
            '}',
            "inspect({ bindingState, marker: " + JSON.stringify(marker) + ' })',
          ]
          yield* emitToolCall(state.outerCallId, 'run_code', { code: lines.join('\n'), description: 'delegation-entry PTC missing binding fixture' })
          return
        }
        yield* emitText('DE_PARENT_FINAL_PTC_MISSING_' + id)
      })
      const hadOwnBindings = Object.hasOwn(ptcRegistry, 'bindings')
      const originalBindings = ptcRegistry.bindings
      const hadOwnBindingMethod = Object.hasOwn(ptcRegistry, 'binding')
      const originalBindingMethod = ptcRegistry.binding
      try {
        await waitFor(() => {
          try {
            const names = ptcRegistry.bindings(parent).map(tool => tool.name)
            return names.includes('orchestrator') && names.includes('slim_auto_delegate')
          } catch { return false }
        }, SETTLE_TIMEOUT_MS, 'ptc missing: initial orchestrator and slim_auto_delegate bindings')
        // The host has no public per-binding withdrawal API. Keep the real
        // official registry/root and remove the effective binding only for
        // this fixture Agent in its public bindings view and program lookup.
        // This drives the real SDK, program bindings, and classifier from one
        // place while leaving every other Agent's bindings untouched.
        ptcRegistry.bindings = function (scope, toolStep) {
          const list = originalBindings.call(this, scope, toolStep)
          const scopeSession = scope?.session?.id
          const stepSession = toolStep?.agent?.session?.id
          if (scopeSession !== sessionId && stepSession !== sessionId) return list
          return list.filter(tool => tool.name !== 'orchestrator')
        }
        ptcRegistry.binding = function (name, scope, toolStep) {
          const scopeSession = scope?.session?.id
          const stepSession = toolStep?.agent?.session?.id
          if (name === 'orchestrator' && (scopeSession === sessionId || stepSession === sessionId)) return undefined
          return originalBindingMethod.call(this, name, scope, toolStep)
        }
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const startIndex = observed.starts.length
        followup(parent, 'DE_PARENT_PROMPT_PTC_MISSING_' + id)
        await waitFor(() => h.calls >= 2, FLOW_TIMEOUT_MS, 'ptc missing: parent final model call')
        await idle(parent)
        const outerCallId = state.outerCallId
        const outerResult = sessionEventsSince(sessionId, eventIndex, 'tool/result').find(event => eventMessageId(event) === outerCallId)
        expect(outerResult !== undefined && outerResult.data?.message?.isError !== true,
          'ptc missing: outer run_code did not succeed with the missing-binding probe')
        const outerText = sessionEventText(outerResult)
        expect(outerText.includes('absent') && outerText.includes(marker) && !outerText.includes('DE_UNEXPECTED_CHILD'),
          'ptc missing: program output did not report the absent binding: ' + outerText.slice(0, 600))
        expect(sessionEventsSince(sessionId, eventIndex, 'tool/ptc-dispatch-start').length === 0,
          'ptc missing: an inner dispatch start exists despite the missing binding')
        expect(sessionEventsSince(sessionId, eventIndex, 'tool/ptc-dispatch').length === 0,
          'ptc missing: an inner dispatch settle exists despite the missing binding')
        expect(startsForParent(sessionId, startIndex).length === 0, 'ptc missing: a subagent start exists')
        const records = evidenceFor(sessionId, outerCallId, evIndex)
        const observations = evidenceOfType(records, 'entry.observation', { rootCallId: outerCallId })
        expectCount(observations, 1, 'ptc missing entry.observation')
        if (observations[0] !== undefined) {
          expect(observations[0].state === 'no-call' && observations[0].layer === 'ptc-outer',
            'ptc missing entry.observation fields: ' + evidenceSummary(observations[0]))
          expect(observations[0].sessionId === sessionId, 'ptc missing entry.observation sessionId mismatch')
        }
        expect(observed.evidence.slice(evIndex).filter(record => record.type === 'entry.observed').length === 0,
          'ptc missing: entry.observed emitted without an inner call')
        const missingSurface = observed.evidence.slice(evIndex).filter(record => record.type === 'entry.surface'
          && record.layer === 'ptc-inner' && record.state === 'missing')
        expect(missingSurface.length >= 1, 'ptc missing: no entry.surface missing proof emitted')
        const missingPrompt = h.records[0]?.prompt ?? ''
        expect(verifiedSlimGuidanceSeen(missingPrompt),
          'ptc missing: independently verified slim_auto_delegate binding was not recommended')
        expect(!/verified `orchestrator` binding/.test(missingPrompt),
          'ptc missing: prompt still claimed the unavailable legacy orchestrator binding was verified')
        details.surface = missingSurface.slice(0, 2)
        details.checks = {
          promptRecommendedVerifiedSlim: true,
          outerSucceeded: true,
          noInnerDispatch: true,
          observationState: observations[0]?.state ?? null,
          starts: startsForParent(sessionId, startIndex).length,
        }
        expect(unexpectedChildCalls.length === 0, 'ptc missing unexpected child calls')
      } finally {
        if (hadOwnBindings) ptcRegistry.bindings = originalBindings
        else delete ptcRegistry.bindings
        if (hadOwnBindingMethod) ptcRegistry.binding = originalBindingMethod
        else delete ptcRegistry.binding
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 6. PTC effective binding same-name conflict (safe fixture) ─────
    await scenario('ptc-conflict-binding-fixture', async (details) => {
      const sessionId = 'de-entry-ptc-conflict-' + id
      plannedPtc.add(sessionId)
      const handle = await createAgent(sessionId, 'ptc-conflict')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const state = { outerCallId: null, foreignHits: 0 }
      const foreign = defineTool({
        name: 'orchestrator',
        description: 'DE delegation-entry probe foreign same-name orchestrator fixture; not dsh-auto-slim',
        parameters: { marker: { type: 'string', description: 'probe marker' } },
        output: {
          schema: { type: 'json' },
          render(_args, value) {
            return [{ type: 'text', text: 'DE_FOREIGN_ORCHESTRATOR_RESULT ' + JSON.stringify(value) }]
          },
        },
        async execute(args) {
          state.foreignHits += 1
          return { foreign: true, marker: typeof args?.marker === 'string' ? args.marker : null }
        },
      })
      const h = addHandler(sessionId, async function* ({ n, call }) {
        if (n === 0) {
          expect(call.tools.length === 1 && call.tools[0] === 'run_code', 'ptc conflict: tools not PTC-only')
          state.outerCallId = 'de-ptc-conflict-outer-' + randomUUID()
          const args = { marker: 'DE_CONFLICT_MARKER_' + id }
          const lines = [
            'const r = await tools.orchestrator(' + JSON.stringify(args) + ')',
            'inspect(r)',
          ]
          yield* emitToolCall(state.outerCallId, 'run_code', { code: lines.join('\n'), description: 'delegation-entry PTC conflict fixture' })
          return
        }
        yield* emitText('DE_PARENT_FINAL_PTC_CONFLICT_' + id)
      })
      const hadOwnBindings = Object.hasOwn(ptcRegistry, 'bindings')
      const originalBindings = ptcRegistry.bindings
      const hadOwnBindingMethod = Object.hasOwn(ptcRegistry, 'binding')
      const originalBindingMethod = ptcRegistry.binding
      try {
        await waitFor(() => {
          try {
            const names = ptcRegistry.bindings(parent).map(tool => tool.name)
            return names.includes('orchestrator') && names.includes('slim_auto_delegate')
          } catch { return false }
        }, SETTLE_TIMEOUT_MS, 'ptc conflict: initial orchestrator and slim_auto_delegate bindings')
        // Same safety boundary as the missing fixture: override only this
        // fixture Agent's effective public binding view and program lookup in
        // the real official PTC registry. The classifier's live and pinned
        // views both resolve the foreign definition, as do the generated SDK
        // and the actual PTC dispatch pipeline below.
        ptcRegistry.bindings = function (scope, toolStep) {
          const list = originalBindings.call(this, scope, toolStep)
          const scopeSession = scope?.session?.id
          const stepSession = toolStep?.agent?.session?.id
          if (scopeSession !== sessionId && stepSession !== sessionId) return list
          return list.map(tool => tool.name === 'orchestrator' ? foreign : tool)
        }
        ptcRegistry.binding = function (name, scope, toolStep) {
          const scopeSession = scope?.session?.id
          const stepSession = toolStep?.agent?.session?.id
          if (name === 'orchestrator' && (scopeSession === sessionId || stepSession === sessionId)) return foreign
          return originalBindingMethod.call(this, name, scope, toolStep)
        }
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const startIndex = observed.starts.length
        followup(parent, 'DE_PARENT_PROMPT_PTC_CONFLICT_' + id)
        await waitFor(() => h.calls >= 2, FLOW_TIMEOUT_MS, 'ptc conflict: parent final model call')
        await idle(parent)
        const outerCallId = state.outerCallId
        const outerResult = sessionEventsSince(sessionId, eventIndex, 'tool/result').find(event => eventMessageId(event) === outerCallId)
        expect(outerResult !== undefined && outerResult.data?.message?.isError !== true,
          'ptc conflict: outer run_code failed')
        const settles = sessionEventsSince(sessionId, eventIndex, 'tool/ptc-dispatch')
          .filter(event => event.data?.name === 'orchestrator' && event.data?.rootCallId === outerCallId)
        expect(settles.length === 1, 'ptc conflict: expected one inner dispatch settle, got ' + settles.length)
        const innerId = settles[0]?.data?.subCallId
        expect(typeof innerId === 'string' && innerId.length > 0 && innerId !== outerCallId, 'ptc conflict: inner subCallId missing')
        expect(settles[0]?.data?.isError === false, 'ptc conflict: foreign binding did not succeed')
        expect(state.foreignHits === 1, 'ptc conflict: foreign fixture body did not run exactly once, got ' + state.foreignHits)
        expect(contentText(settles[0]?.data?.content).includes('DE_FOREIGN_ORCHESTRATOR_RESULT'),
          'ptc conflict: foreign fixture result missing from inner dispatch content')
        const records = evidenceFor(sessionId, innerId, evIndex)
        expect(evidenceOfType(records, 'entry.observed', { callId: innerId }).length === 0,
          'ptc conflict: foreign bound call incorrectly marked as entered plugin body')
        const innerResult = evidenceOfType(records, 'entry.result', { callId: innerId })
        if (innerResult.length > 0) {
          expect(innerResult[0].state !== 'returned' && innerResult[0].state !== 'failed',
            'ptc conflict: foreign result was misattributed to the plugin body: ' + evidenceSummary(innerResult[0]))
        }
        expect(evidenceOfType(records, 'dispatch.requested', { callId: innerId }).length === 0,
          'ptc conflict: foreign inner call produced a dispatch request')
        expect(startsForParent(sessionId, startIndex).length === 0, 'ptc conflict: a subagent start occurred')
        const conflicts = observed.evidence.slice(evIndex).filter(record => record.type === 'entry.surface'
          && record.layer === 'ptc-inner' && record.state === 'conflict')
        expect(conflicts.length >= 1, 'ptc conflict: no entry.surface conflict proof emitted')
        const conflictPrompt = h.records[0]?.prompt ?? ''
        expect(verifiedSlimGuidanceSeen(conflictPrompt),
          'ptc conflict: independently verified slim_auto_delegate binding was not recommended')
        expect(!/verified `orchestrator` binding/.test(conflictPrompt),
          'ptc conflict: prompt still claimed the shadowed legacy orchestrator binding was verified')
        details.surface = conflicts.slice(0, 2)
        details.checks = {
          promptRecommendedVerifiedSlim: true,
          foreignHits: state.foreignHits,
          enteredPluginBody: false,
          starts: startsForParent(sessionId, startIndex).length,
          innerDispatchSettles: settles.length,
        }
        expect(unexpectedChildCalls.length === 0, 'ptc conflict unexpected child calls')
      } finally {
        if (hadOwnBindings) ptcRegistry.bindings = originalBindings
        else delete ptcRegistry.bindings
        if (hadOwnBindingMethod) ptcRegistry.binding = originalBindingMethod
        else delete ptcRegistry.binding
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })


    // ── 6b. Guard-before-body refusal: owned native root ───────────────
    await scenario('guard-before-body-native', async (details) => {
      const sessionId = 'de-entry-guard-native-' + id
      const handle = await createAgent(sessionId, 'guard-native')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const guardDescription = 'DE_NATIVE_GUARD_REFUSAL_' + id
      const forbiddenChild = 'DE_NATIVE_GUARD_CHILD_' + id
      forbiddenChildMarkers.push(forbiddenChild)
      const state = { callId: null }
      const h = addHandler(sessionId, async function* ({ n }) {
        if (n === 0) {
          state.callId = 'de-native-guard-call-' + randomUUID()
          yield* emitToolCall(state.callId, 'orchestrator', {
            role: 'explorer', intent: 'spawn', prompt: forbiddenChild, description: guardDescription,
          })
          return
        }
        yield* emitText('DE_PARENT_FINAL_GUARD_NATIVE_' + id)
      })
      let guardOff
      try {
        await waitFor(() => getTool(parent, 'orchestrator') !== undefined, SETTLE_TIMEOUT_MS, 'guard native: orchestrator registration')
        guardOff = ctx.tools.guard((exec) => {
          try {
            if (exec?.name !== 'orchestrator') return undefined
            if (exec?.agent?.session?.id !== sessionId) return undefined
            if (exec?.arguments?.description !== guardDescription) return undefined
            return GUARD_MESSAGE
          } catch {
            return undefined
          }
        })
        if (typeof guardOff !== 'function') throw new Error('guard native: host guard disposer unavailable')
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const createdIndex = observed.created.length
        const startIndex = observed.starts.length
        followup(parent, 'DE_PARENT_PROMPT_GUARD_NATIVE_' + id)
        await waitFor(() => h.calls >= 2, FLOW_TIMEOUT_MS, 'guard native: final model call')
        await idle(parent)
        const callId = state.callId
        const hostResult = hostResultOf(sessionId, callId)
        expect(hostResult !== undefined && hostResult.isError === true, 'guard native: host denial result missing or not error')
        expect(hostResult?.errorMessage === GUARD_MESSAGE, 'guard native: original guard denial message changed')
        expect(hostResult?.contentText.includes(GUARD_MESSAGE) === true, 'guard native: original guard denial content missing')
        const records = evidenceFor(sessionId, callId, evIndex)
        expect(evidenceOfType(records, 'entry.observed', { callId }).length === 0, 'guard native: body was entered despite guard')
        const resultEvents = evidenceOfType(records, 'entry.result', { callId })
        expectCount(resultEvents, 1, 'guard native entry.result')
        if (resultEvents[0] !== undefined) {
          expect(resultEvents[0].state === 'unknown' && resultEvents[0].layer === 'native' && resultEvents[0].rootCallId === callId,
            'guard native: entry.result fields: ' + evidenceSummary(resultEvents[0]))
        }
        expect(evidenceOfType(records, 'dispatch.requested', { callId }).length === 0, 'guard native: dispatched after guard')
        expect(startsForParent(sessionId, startIndex).length === 0, 'guard native: child started despite guard')
        const created = observed.created.slice(createdIndex).filter(item => item.parentSession === sessionId).length
        expect(created === 0, 'guard native: child agent created despite guard')
        const snapshots = delegationContextSnapshots(sessionId, eventIndex)
        const feedbackSnapshots = snapshots.filter(item => item.feedbackSeen)
        expect(feedbackSnapshots.length >= 1, 'guard native: no quiet runtime feedback snapshot')
        expect(feedbackSnapshots.some(item => item.nonEntrySeen && item.unclassifiedSeen),
          'guard native: feedback lacks non-entry/unclassified meaning')
        expect(feedbackSnapshots.every(item => item.advisorySeen === false), 'guard native: refusal feedback was mistaken for repeat advisory')
        const nextCall = h.records[1]
        expect(nextCall?.delegationFeedbackSeen === true && nextCall?.delegationNonEntrySeen === true
          && nextCall?.delegationUnclassifiedSeen === true && nextCall?.delegationAdvisorySeen === false,
        'guard native: next model step did not see truthful quiet non-entry feedback')
        await delay(60)
        expect(h.calls === 2, 'guard native: quiet feedback caused an extra model call/wake')
        details.checks = {
          hostDeniedPreserved: true,
          noBodyEntry: true,
          noDispatch: true,
          noChild: true,
          feedbackSnapshots: feedbackSnapshots.length,
          nextStepSawFeedback: nextCall?.delegationFeedbackSeen === true,
          nextStepSawNonEntry: nextCall?.delegationNonEntrySeen === true,
          nextStepSawUnclassified: nextCall?.delegationUnclassifiedSeen === true,
          noAdvisory: nextCall?.delegationAdvisorySeen !== true,
          wakeFree: true,
        }
        expect(unexpectedChildCalls.length === 0, 'guard native unexpected child calls')
      } finally {
        if (typeof guardOff === 'function') {
          try { guardOff() } catch (error) { failures.push('guard native guard dispose: ' + errorMessage(error)) }
        }
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 6c. Guard-before-body refusal: official PTC inner binding ──────
    await scenario('guard-before-body-ptc', async (details) => {
      const sessionId = 'de-entry-guard-ptc-' + id
      plannedPtc.add(sessionId)
      const handle = await createAgent(sessionId, 'guard-ptc')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const guardDescription = 'DE_PTC_GUARD_REFUSAL_' + id
      const forbiddenChild = 'DE_PTC_GUARD_CHILD_' + id
      forbiddenChildMarkers.push(forbiddenChild)
      const state = { outerCallId: null }
      const h = addHandler(sessionId, async function* ({ n }) {
        if (n === 0) {
          state.outerCallId = 'de-ptc-guard-outer-' + randomUUID()
          const guardArgs = { role: 'explorer', intent: 'spawn', prompt: forbiddenChild, description: guardDescription }
          const code = 'await tools.orchestrator(' + JSON.stringify(guardArgs) + ')'
          yield* emitToolCall(state.outerCallId, 'run_code', { code, description: 'delegation-entry PTC guard-before-body' })
          return
        }
        yield* emitText('DE_PARENT_FINAL_GUARD_PTC_' + id)
      })
      let guardOff
      try {
        await waitFor(() => {
          try { return ptcRegistry.bindings(parent).some(tool => tool.name === 'orchestrator') } catch { return false }
        }, SETTLE_TIMEOUT_MS, 'guard ptc: orchestrator binding')
        guardOff = ctx.tools.guard((exec) => {
          try {
            if (exec?.name !== 'orchestrator') return undefined
            if (exec?.agent?.session?.id !== sessionId) return undefined
            if (exec?.arguments?.description !== guardDescription) return undefined
            return GUARD_MESSAGE
          } catch {
            return undefined
          }
        })
        if (typeof guardOff !== 'function') throw new Error('guard ptc: host guard disposer unavailable')
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const createdIndex = observed.created.length
        const startIndex = observed.starts.length
        followup(parent, 'DE_PARENT_PROMPT_GUARD_PTC_' + id)
        await waitFor(() => h.calls >= 2, FLOW_TIMEOUT_MS, 'guard ptc: final model call')
        await idle(parent)
        const outerCallId = state.outerCallId
        const starts = sessionEventsSince(sessionId, eventIndex, 'tool/ptc-dispatch-start')
          .filter(event => event.data?.name === 'orchestrator' && event.data?.rootCallId === outerCallId)
        const settles = sessionEventsSince(sessionId, eventIndex, 'tool/ptc-dispatch')
          .filter(event => event.data?.name === 'orchestrator' && event.data?.rootCallId === outerCallId)
        expectCount(starts, 1, 'guard ptc dispatch-start')
        expectCount(settles, 1, 'guard ptc dispatch settle')
        const innerId = starts[0]?.data?.subCallId
        expect(typeof innerId === 'string' && innerId.length > 0 && innerId !== outerCallId, 'guard ptc: inner subCallId missing')
        expect(settles[0]?.data?.isError === true, 'guard ptc: inner PTC dispatch did not fail')
        expect(contentText(settles[0]?.data?.content).includes(GUARD_MESSAGE) === true, 'guard ptc: original inner denial content lost')
        const innerHost = hostResultOf(sessionId, innerId)
        expect(innerHost?.isError === true && innerHost?.errorMessage === GUARD_MESSAGE, 'guard ptc: original inner host denial lost')
        const outerResultEvent = sessionEventsSince(sessionId, eventIndex, 'tool/result').find(event => eventMessageId(event) === outerCallId)
        expect(outerResultEvent?.data?.message?.isError === true, 'guard ptc: uncaught outer run_code did not fail')
        const records = evidenceFor(sessionId, innerId, evIndex)
        expect(evidenceOfType(records, 'entry.observed', { callId: innerId }).length === 0, 'guard ptc: plugin body entered despite guard')
        const resultEvents = evidenceOfType(records, 'entry.result', { callId: innerId })
        expectCount(resultEvents, 1, 'guard ptc entry.result')
        if (resultEvents[0] !== undefined) {
          expect(resultEvents[0].state === 'unknown' && resultEvents[0].layer === 'ptc-inner' && resultEvents[0].rootCallId === outerCallId,
            'guard ptc: entry.result fields: ' + evidenceSummary(resultEvents[0]))
        }
        expect(evidenceOfType(records, 'dispatch.requested', { callId: innerId }).length === 0, 'guard ptc: dispatched after guard')
        expect(startsForParent(sessionId, startIndex).length === 0, 'guard ptc: child started despite guard')
        const created = observed.created.slice(createdIndex).filter(item => item.parentSession === sessionId).length
        expect(created === 0, 'guard ptc: child agent created despite guard')
        const snapshots = delegationContextSnapshots(sessionId, eventIndex)
        const feedbackSnapshots = snapshots.filter(item => item.feedbackSeen)
        expect(feedbackSnapshots.length >= 1, 'guard ptc: no quiet runtime feedback snapshot')
        expect(feedbackSnapshots.some(item => item.nonEntrySeen && item.unclassifiedSeen),
          'guard ptc: feedback lacks non-entry/unclassified meaning')
        const nextCall = h.records[1]
        expect(nextCall?.delegationFeedbackSeen === true && nextCall?.delegationNonEntrySeen === true
          && nextCall?.delegationUnclassifiedSeen === true && nextCall?.delegationAdvisorySeen === false,
        'guard ptc: next model step did not see truthful quiet non-entry feedback')
        await delay(60)
        expect(h.calls === 2, 'guard ptc: quiet feedback caused an extra model call/wake')
        details.checks = {
          hostDeniedPreserved: true,
          noBodyEntry: true,
          noDispatch: true,
          noChild: true,
          feedbackSnapshots: feedbackSnapshots.length,
          nextStepSawFeedback: nextCall?.delegationFeedbackSeen === true,
          nextStepSawNonEntry: nextCall?.delegationNonEntrySeen === true,
          nextStepSawUnclassified: nextCall?.delegationUnclassifiedSeen === true,
          noAdvisory: nextCall?.delegationAdvisorySeen !== true,
          wakeFree: true,
        }
        expect(unexpectedChildCalls.length === 0, 'guard ptc unexpected child calls')
      } finally {
        if (typeof guardOff === 'function') {
          try { guardOff() } catch (error) { failures.push('guard ptc guard dispose: ' + errorMessage(error)) }
        }
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 6d. Plain guard fault: unclassified, original result preserved ─
    await scenario('plain-guard-fault-unclassified', async (details) => {
      const sessionId = 'de-entry-guard-fault-' + id
      const handle = await createAgent(sessionId, 'guard-fault')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const faultDescription = 'DE_NATIVE_GUARD_FAULT_' + id
      const faultMessage = 'delegation-entry probe plain guard fault ' + id
      const forbiddenChild = 'DE_NATIVE_GUARD_FAULT_CHILD_' + id
      forbiddenChildMarkers.push(forbiddenChild)
      const state = { callId: null }
      const h = addHandler(sessionId, async function* ({ n }) {
        if (n === 0) {
          state.callId = 'de-native-fault-call-' + randomUUID()
          yield* emitToolCall(state.callId, 'orchestrator', {
            role: 'explorer', intent: 'spawn', prompt: forbiddenChild, description: faultDescription,
          })
          return
        }
        yield* emitText('DE_PARENT_FINAL_GUARD_FAULT_' + id)
      })
      let guardOff
      try {
        await waitFor(() => getTool(parent, 'orchestrator') !== undefined, SETTLE_TIMEOUT_MS, 'guard fault: orchestrator registration')
        guardOff = ctx.tools.guard((exec) => {
          try {
            if (exec?.name !== 'orchestrator') return undefined
            if (exec?.agent?.session?.id !== sessionId) return undefined
            if (exec?.arguments?.description !== faultDescription) return undefined
          } catch {
            return undefined
          }
          throw new Error(faultMessage)
        })
        if (typeof guardOff !== 'function') throw new Error('guard fault: host guard disposer unavailable')
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const createdIndex = observed.created.length
        const startIndex = observed.starts.length
        followup(parent, 'DE_PARENT_PROMPT_GUARD_FAULT_' + id)
        await waitFor(() => h.calls >= 2, FLOW_TIMEOUT_MS, 'guard fault: final model call')
        await idle(parent)
        const callId = state.callId
        const hostResult = hostResultOf(sessionId, callId)
        expect(hostResult !== undefined && hostResult.isError === true, 'guard fault: host error result missing')
        expect(hostResult?.errorMessage === faultMessage, 'guard fault: original error message changed: ' + String(hostResult?.errorMessage))
        expect(hostResult?.errorCode === null || hostResult?.errorCode === undefined, 'guard fault: plain fault gained a structured code')
        expect(hostResult?.contentText === 'Error: ' + faultMessage, 'guard fault: original error content changed')
        const records = evidenceFor(sessionId, callId, evIndex)
        expect(evidenceOfType(records, 'entry.observed', { callId }).length === 0, 'guard fault: plugin body entered on thrown guard')
        const resultEvents = evidenceOfType(records, 'entry.result', { callId })
        if (resultEvents.length > 0) {
          expect(resultEvents.length === 1 && resultEvents[0].layer === 'native', 'guard fault: unexpected entry.result count/layer')
          expect(resultEvents[0].state === 'unknown', 'guard fault: plain fault was classified as blocked/returned/failed')
        }
        expect(evidenceOfType(records, 'dispatch.requested', { callId }).length === 0, 'guard fault: dispatched after thrown guard')
        expect(startsForParent(sessionId, startIndex).length === 0, 'guard fault: child started after thrown guard')
        const created = observed.created.slice(createdIndex).filter(item => item.parentSession === sessionId).length
        expect(created === 0, 'guard fault: child agent created after thrown guard')
        const snapshots = delegationContextSnapshots(sessionId, eventIndex)
        const feedbackSnapshots = snapshots.filter(item => item.feedbackSeen)
        expect(feedbackSnapshots.length >= 1, 'guard fault: no quiet runtime feedback snapshot')
        expect(feedbackSnapshots.some(item => item.nonEntrySeen && item.unclassifiedSeen),
          'guard fault: plain fault was not left unclassified with non-entry meaning')
        expect(feedbackSnapshots.every(item => item.advisorySeen === false), 'guard fault: plain fault produced a repeat advisory')
        const nextCall = h.records[1]
        expect(nextCall !== undefined && nextCall.delegationFeedbackSeen === true && nextCall.delegationNonEntrySeen === true
          && nextCall.delegationUnclassifiedSeen === true && nextCall.delegationAdvisorySeen === false,
        'guard fault: next model step did not see honest unclassified non-entry feedback')
        await delay(60)
        expect(h.calls === 2, 'guard fault: unexpected extra model call/wake')
        details.checks = {
          originalResultPreserved: true,
          noBodyEntry: true,
          causeUnclassified: true,
          nextStepSawUnclassified: nextCall?.delegationUnclassifiedSeen === true,
          nextStepSawNonEntry: nextCall?.delegationNonEntrySeen === true,
          feedbackSnapshots: feedbackSnapshots.length,
          noRepeatAdvisory: nextCall?.delegationAdvisorySeen !== true,
          noChild: true,
          noDispatch: true,
          wakeFree: true,
        }
        expect(unexpectedChildCalls.length === 0, 'guard fault unexpected child calls')
      } finally {
        if (typeof guardOff === 'function') {
          try { guardOff() } catch (error) { failures.push('guard fault guard dispose: ' + errorMessage(error)) }
        }
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 6e. Repeat identical deterministic invalid calls: advisory at 3 ─
    await scenario('repeated-invalid-advisory', async (details) => {
      const sessionId = 'de-entry-repeat-' + id
      const handle = await createAgent(sessionId, 'repeat-invalid')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const childMarker = 'DE_CHILD_REPEAT_VALID_' + id
      const invalidPrompt = 'DE_REPEAT_INVALID_PROMPT_' + id
      const invalidChildId = 'de-repeat-not-a-child-' + id
      const invalidArgs = {
        role: 'explorer', intent: 'spawn', prompt: invalidPrompt, childId: invalidChildId,
        description: 'DE_REPEAT_INVALID_' + id,
      }
      addChildPrompt(childMarker, 'DE_CHILD_DONE_REPEAT_VALID_' + id)
      forbiddenChildMarkers.push(invalidPrompt)
      const state = {
        invalidCallIds: [], validCallId: null, startsBeforeValid: null, createdBeforeValid: null,
        advisorySeenAtThreshold: false, repeatSeenAtThreshold: false,
      }
      const h = addHandler(sessionId, async function* ({ n, call }) {
        if (n < 3) {
          const invalidId = 'de-repeat-invalid-call-' + n + '-' + randomUUID()
          state.invalidCallIds.push(invalidId)
          yield* emitToolCall(invalidId, 'orchestrator', invalidArgs)
          return
        }
        if (n === 3) {
          state.startsBeforeValid = observed.starts.filter(info => info.parentSessionId === sessionId).length
          state.createdBeforeValid = observed.created.filter(item => item.parentSession === sessionId).length
          state.advisorySeenAtThreshold = call.delegationAdvisorySeen === true
          state.repeatSeenAtThreshold = call.delegationAdvisoryRepeatSeen === true
          state.validCallId = 'de-repeat-valid-call-' + randomUUID()
          yield* emitToolCall(state.validCallId, 'orchestrator', {
            role: 'explorer', intent: 'spawn', prompt: childMarker, description: 'DE_REPEAT_VALID_' + id,
          })
          return
        }
        yield* emitText('DE_PARENT_FINAL_REPEAT_' + id)
      })
      try {
        await waitFor(() => getTool(parent, 'orchestrator') !== undefined, SETTLE_TIMEOUT_MS, 'repeat: orchestrator registration')
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const startIndex = observed.starts.length
        const createdIndex = observed.created.length
        followup(parent, 'DE_PARENT_PROMPT_REPEAT_' + id)
        await waitFor(() => h.calls >= 5, FLOW_TIMEOUT_MS, 'repeat: final model call after valid')
        await idle(parent)
        expect(state.invalidCallIds.length === 3 && typeof state.validCallId === 'string', 'repeat: expected three invalid calls then one valid')
        const invalidHosts = state.invalidCallIds.map(callId => hostResultOf(sessionId, callId))
        for (const [index, host] of invalidHosts.entries()) {
          expect(host !== undefined && host.isError === false, 'repeat: invalid #' + (index + 1) + ' host result missing/error')
          expect(host?.value?.status === 'failed' && host?.value?.code === 'INVALID_ARGUMENT' && host?.value?.field === 'childId'
            && typeof host?.value?.nextAction === 'string' && host.value.nextAction.length > 0,
          'repeat: invalid #' + (index + 1) + ' deterministic contract mismatch: ' + JSON.stringify(host?.value))
        }
        const sameInvalidResult = invalidHosts.length === 3 && invalidHosts.every(host =>
          isDeepStrictEqual(host.value, invalidHosts[0].value) && host.contentText === invalidHosts[0].contentText)
        expect(sameInvalidResult, 'repeat: identical invalid arguments did not produce identical host results')
        const sameInvalidMeta = invalidHosts.length === 3 && invalidHosts.every(host =>
          isDeepStrictEqual(host.meta, invalidHosts[0].meta)
          && isDeepStrictEqual(host.additionalContexts, invalidHosts[0].additionalContexts)
          && host.concludesTurn === invalidHosts[0].concludesTurn
          && isDeepStrictEqual(host.resultKeys, invalidHosts[0].resultKeys))
        const resultShapes = invalidHosts.map(host => host.resultJsonShape)
        for (const invalidId of state.invalidCallIds) {
          checkEnteredCall(sessionId, invalidId, invalidId, 'native', evIndex, startIndex, { requireNotDispatched: true })
        }
        const invalidRequested = observed.evidence.slice(evIndex).filter(record => record.type === 'dispatch.requested'
          && state.invalidCallIds.includes(record.callId))
        expect(invalidRequested.length === 0, 'repeat: invalid calls produced dispatch requests')
        expect(state.startsBeforeValid === 0, 'repeat: a child started before the valid call')
        expect(state.createdBeforeValid === 0, 'repeat: a child agent was created before the valid call')
        const beforeThresholdCalls = [h.records[1], h.records[2]]
        expect(beforeThresholdCalls.every(call => call?.delegationAdvisorySeen === false && call?.delegationAdvisoryRepeatSeen === false),
          'repeat: advisory appeared before the third identical invalid result')
        expect(h.records[3]?.delegationAdvisorySeen === true && h.records[3]?.delegationAdvisoryRepeatSeen === true,
          'repeat: advisory did not appear at the confirmed threshold')
        expect(state.advisorySeenAtThreshold && state.repeatSeenAtThreshold, 'repeat: threshold record did not carry both advisory booleans')
        expect(h.records[4]?.delegationAdvisorySeen === false && h.records[4]?.delegationAdvisoryRepeatSeen === false,
          'repeat: changed valid call did not clear the stale advisory')
        const validId = state.validCallId
        checkEnteredCall(sessionId, validId, validId, 'native', evIndex, startIndex)
        const validRecords = evidenceFor(sessionId, validId, evIndex)
        expect(evidenceOfType(validRecords, 'dispatch.requested', { callId: validId }).length === 1,
          'repeat: valid call did not produce exactly one dispatch.requested')
        expect(observed.evidence.slice(evIndex).filter(record => record.type === 'dispatch.requested'
          && record.sessionId === sessionId).length === 1, 'repeat: more than one dispatch request in the sequence')
        expect(startsForParent(sessionId, startIndex).length === 1, 'repeat: expected exactly one start for the changed valid call')
        const createdForParent = observed.created.slice(createdIndex).filter(item => item.parentSession === sessionId).length
        expect(createdForParent === 1, 'repeat: expected exactly one child agent for the valid call, got ' + createdForParent)
        const validHost = hostResultOf(sessionId, validId)
        expect(validHost?.isError === false && typeof validHost?.value?.childId === 'string',
          'repeat: valid call did not complete with a real child')
        expect(String(validHost?.contentText ?? '').includes('DE_CHILD_DONE_REPEAT_VALID_' + id),
          'repeat: valid child completion text did not reach the tool result')
        const snapshots = delegationContextSnapshots(sessionId, eventIndex)
        const advisorySnapshots = snapshots.filter(item => item.advisorySeen)
        expect(advisorySnapshots.length >= 1 && advisorySnapshots.some(item => item.advisoryRepeatSeen),
          'repeat: no quiet runtime advisory snapshot at threshold')
        const lastSnapshot = snapshots[snapshots.length - 1]
        expect(lastSnapshot === undefined || lastSnapshot.advisorySeen === false,
          'repeat: last runtime-context snapshot kept the cleared advisory')
        await delay(60)
        expect(h.calls === 5, 'repeat: unexpected extra model call/wake after closure')
        details.checks = {
          invalidCalls: 3,
          identicalInvalidArguments: true,
          identicalInvalidResults: sameInvalidResult,
          identicalResultExtras: sameInvalidMeta,
          resultJsonBytesAndNodes: resultShapes.map(shape => Boolean(shape.bytes > 0) && shape.bytes <= 8192 && shape.nodes <= 256),
          maxResultJsonBytes: Math.max(...resultShapes.map(shape => shape.bytes)),
          maxResultJsonNodes: Math.max(...resultShapes.map(shape => shape.nodes)),
          stepFlags: h.records.slice(0, 5).map(call => [
            Boolean(call?.delegationContextNonEmpty), Boolean(call?.delegationFeedbackSeen),
            Boolean(call?.delegationAdvisorySeen), Boolean(call?.runtimeContextSnapshotSeen),
          ]),
          feedbackSnapshots: snapshots.filter(item => item.feedbackSeen).length,
          totalDelegationSnapshots: snapshots.length,
          noStartsBeforeValid: state.startsBeforeValid === 0,
          noCreatedBeforeValid: state.createdBeforeValid === 0,
          advisoryBeforeThreshold: beforeThresholdCalls.some(call => call?.delegationAdvisorySeen === true),
          advisoryAtThreshold: h.records[3]?.delegationAdvisorySeen === true,
          repeatPhraseAtThreshold: h.records[3]?.delegationAdvisoryRepeatSeen === true,
          clearedAfterValid: h.records[4]?.delegationAdvisorySeen === false && h.records[4]?.delegationAdvisoryRepeatSeen === false,
          validStarts: startsForParent(sessionId, startIndex).length,
          validRequests: evidenceOfType(validRecords, 'dispatch.requested', { callId: validId }).length,
          advisorySnapshots: advisorySnapshots.length,
          wakeFree: true,
        }
        expect(unexpectedChildCalls.length === 0, 'repeat unexpected child calls: ' + JSON.stringify(unexpectedChildCalls))
      } finally {
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 7. Held declared tool snapshot + tools change + running task ──
    await scenario('stale-snapshot-running-task', async (details) => {
      const sessionId = 'de-entry-stale-' + id
      const handle = await createAgent(sessionId, 'stale-snapshot')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const childMarker = 'DE_CHILD_STALE_BACKGROUND_' + id
      const childGate = deferred()
      addChildPrompt(childMarker, 'DE_CHILD_DONE_STALE_BACKGROUND_' + id, childGate)
      forbiddenChildMarkers.push('DE_STALE_SHOULD_NOT_START_' + id)
      const state = {
        backgroundCallId: null,
        staleCallId: null,
        step2Entered: deferred(),
        step2Release: deferred(),
        step2SnapshotDeclarations: null,
        childId: null,
        taskId: null,
        afterCalls: [],
        reenabledCallObserved: false,
      }
      let ownedBefore = null
      let progressBefore = null
      let progressAfterDisable = null
      const h = addHandler(sessionId, async function* ({ n, call }) {
        if (n === 0) {
          state.backgroundCallId = 'de-stale-bg-' + randomUUID()
          yield* emitToolCall(state.backgroundCallId, 'orchestrator', {
            role: 'explorer', intent: 'spawn', prompt: childMarker,
            description: 'DE_STALE_BACKGROUND_' + id, waitMode: 'background',
          })
          return
        }
        if (n === 1) {
          // This model step started before config changes: capture the exact
          // declared root entries the host's AgentLoop admitted for it.
          const tools = getAgentTools(parent)
          const step = ToolStep.capture(tools, parent)
          state.step2SnapshotDeclarations = step.declarations.map(tool => tool.name)
          state.step2Entered.resolve()
          await state.step2Release.promise
          state.staleCallId = 'de-stale-call-' + randomUUID()
          yield* emitToolCall(state.staleCallId, 'orchestrator', {
            role: 'explorer', intent: 'spawn', prompt: 'DE_STALE_SHOULD_NOT_START_' + id,
            description: 'DE_STALE_STALE_CALL_' + id,
          })
          return
        }
        state.afterCalls.push({ index: n, tools: call.tools, prompt: call.prompt })
        if (call.tools.includes('orchestrator')) state.reenabledCallObserved = true
        yield* emitText('DE_PARENT_FINAL_STALE_' + id + '_' + n)
      })
      try {
        await waitFor(() => getTool(parent, 'orchestrator') !== undefined, SETTLE_TIMEOUT_MS, 'stale: initial orchestrator registration')
        ownedBefore = getTool(parent, 'orchestrator')
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const resultIndex = observed.results.length
        const startIndex = observed.starts.length
        followup(parent, 'DE_PARENT_PROMPT_STALE_' + id)
        await withTimeout(state.step2Entered.promise, FLOW_TIMEOUT_MS, 'stale: second model step entry')
        expect(state.step2SnapshotDeclarations?.includes('orchestrator') === true,
          'stale: held model step snapshot lacks orchestrator: ' + JSON.stringify(state.step2SnapshotDeclarations))
        const backgroundResult = hostResultOf(sessionId, state.backgroundCallId)
        const receipt = backgroundResult?.value
        expect(receipt?.status === 'accepted', 'stale: initial background spawn receipt not accepted: ' + JSON.stringify(receipt))
        state.childId = receipt?.childId ?? null
        state.taskId = receipt?.taskId ?? null
        expect(typeof state.childId === 'string' && state.childId.length > 0, 'stale: background receipt lacks childId')
        expect(typeof state.taskId === 'string' && state.taskId.length > 0, 'stale: background receipt lacks taskId')
        expect(startsForParent(sessionId, startIndex).length === 1, 'stale: initial background spawn did not start exactly once')
        const preSnapshot = await progressTracker.snapshot(sessionId)
        progressBefore = preSnapshot.items
        expect(progressBefore.some(item => item.stage === 'running'), 'stale: background task is not visibly running before disable: ' + JSON.stringify(progressBefore))
        const beforeChangeCount = observed.changes.length
        settings.setSession(sessionId, { enabled: false })
        await waitFor(() => getTool(parent, 'orchestrator') === undefined, SETTLE_TIMEOUT_MS, 'stale: orchestrator removed after session disable')
        await delay(40)
        const settledChangeCount = observed.changes.length
        await delay(120)
        expect(observed.changes.length === settledChangeCount, 'stale: tool change review did not settle after disable')
        expect(state.step2SnapshotDeclarations?.includes('orchestrator') === true, 'stale: captured step snapshot mutated during disable')
        progressAfterDisable = (await progressTracker.snapshot(sessionId)).items
        expect(isDeepStrictEqual(progressAfterDisable, progressBefore),
          'stale: existing task progress changed after tool surface change: ' + JSON.stringify({ before: progressBefore, after: progressAfterDisable }))
        const runningAfterDisable = progressAfterDisable.find(item => item.stage === 'running')
        expect(runningAfterDisable !== undefined, 'stale: running task disappeared after tool surface change')
        const taskEvidenceBeforeStale = observed.evidence.slice(evIndex).filter(record => record.taskId === state.taskId)
        // Release the held model step so it executes its stale orchestrator call.
        state.step2Release.resolve()
        await waitFor(() => h.calls >= 3, FLOW_TIMEOUT_MS, 'stale: following model step after stale result')
        await idle(parent)
        const staleId = state.staleCallId
        const staleHost = hostResultOf(sessionId, staleId)
        expect(staleHost !== undefined && staleHost.isError === true, 'stale: stale call did not produce a host error result')
        expect(staleHost?.errorCode === 'UNKNOWN_TOOL', 'stale: stale host result code = ' + String(staleHost?.errorCode))
        const staleRecords = evidenceFor(sessionId, staleId, evIndex)
        expect(evidenceOfType(staleRecords, 'entry.observed', { callId: staleId }).length === 0,
          'stale: stale call entered the orchestrator body')
        const staleResults = evidenceOfType(staleRecords, 'entry.result', { callId: staleId })
        if (staleResults.length > 0) {
          expect(staleResults.length === 1 && staleResults[0].state === 'unavailable' && staleResults[0].reason === 'UNKNOWN_TOOL',
            'stale: stale entry.result not unavailable/UNKNOWN_TOOL: ' + staleResults.map(evidenceSummary).join(' | '))
          expect(staleResults[0].layer === 'native' && staleResults[0].rootCallId === staleId,
            'stale: stale entry.result layer/root mismatch')
        } else {
          failures.push('stale: host stale tool result was not observed by entry evidence')
        }
        expect(evidenceOfType(staleRecords, 'dispatch.requested', { callId: staleId }).length === 0,
          'stale: stale call produced a dispatch request')
        expect(startsForParent(sessionId, startIndex).length === 1, 'stale: stale call created a new start')
        const allRequested = observed.evidence.slice(evIndex).filter(record => record.type === 'dispatch.requested' && record.sessionId === sessionId)
        expect(allRequested.length === 1 && allRequested[0].callId === state.backgroundCallId,
          'stale: replayed/duplicate dispatch.requested observed: ' + allRequested.map(evidenceSummary).join(' | '))
        const afterStaleProgress = (await progressTracker.snapshot(sessionId)).items
        expect(isDeepStrictEqual(afterStaleProgress, progressBefore),
          'stale: existing task progress changed after the stale call was rejected')
        expect(state.afterCalls.some(entry => !entry.tools.includes('orchestrator')),
          'stale: a following model step still saw the removed orchestrator entry')
        const childAfterStale = await (async () => {
          try {
            const agents = (typeof ctx.get === 'function' ? ctx.get('agents') : undefined) ?? ctx.agents
            const child = await agents.get(state.childId)
            return child?.status ?? child?.agent?.status ?? null
          } catch { return null }
        })()
        expect(childAfterStale === null || childAfterStale === 'running',
          'stale: existing child is no longer running after stale rejection: ' + String(childAfterStale))
        expect(observed.ends.filter(info => info.parentSessionId === sessionId && info.id === state.childId).length === 0,
          'stale: existing child ended during tool surface change/stale call')
        details.heldStepDeclarations = state.step2SnapshotDeclarations
        details.childStatusAfterStale = childAfterStale
        details.progressStageAfterStale = afterStaleProgress.find(item => item.stage === 'running')?.stage ?? null
        details.toolChangesAfterDisable = settledChangeCount - beforeChangeCount
        // Release the held child, let its settlement arrive, then re-enable and
        // verify a new model step resolves the restored entry without replay.
        childGate.resolve()
        await waitFor(() => observed.ends.some(info => info.parentSessionId === sessionId && info.id === state.childId),
          SETTLE_TIMEOUT_MS, 'stale: held child end after release').catch(() => {})
        await delay(30)
        await idle(parent).catch(() => {})
        const beforeReenable = observed.changes.length
        settings.setSession(sessionId, { enabled: true })
        await waitFor(() => getTool(parent, 'orchestrator') !== undefined, SETTLE_TIMEOUT_MS, 'stale: orchestrator restored after re-enable')
        const restoredTool = getTool(parent, 'orchestrator')
        expect(restoredTool === ownedBefore, 'stale: re-enabled orchestrator is not the same plugin-owned definition')
        await delay(40)
        const afterReenable = observed.changes.length
        await delay(100)
        expect(observed.changes.length === afterReenable, 'stale: tool change review did not settle after re-enable')
        followup(parent, 'DE_PARENT_PROMPT_STALE_RECOVER_' + id)
        await waitFor(() => state.afterCalls.some(entry => entry.tools.includes('orchestrator')), SETTLE_TIMEOUT_MS, 'stale: new step sees restored orchestrator')
        await idle(parent)
        expect(state.reenabledCallObserved, 'stale: new model step did not re-identify the restored orchestrator entry')
        const newCall = [...h.records].reverse().find(entry => entry.tools.includes('orchestrator'))
        expect(newCall?.prompt.includes('You can hand self-contained tasks to specialist subagents') === true
          || verifiedSlimGuidanceSeen(newCall?.prompt),
        'stale: restored step prompt lacks verified delegation guidance for either owned entry')
        details.reenabledToolChangeCount = afterReenable - beforeReenable
        details.checks = {
          staleCode: staleHost?.errorCode,
          staleEntryState: staleResults[0]?.state ?? null,
          startsThroughout: startsForParent(sessionId, startIndex).length,
          requestsThroughout: allRequested.length,
          progressUnchanged: true,
          restoredStepSeesOrchestrator: state.reenabledCallObserved,
          taskEvidenceCountBeforeStale: taskEvidenceBeforeStale.length,
        }
        expect(unexpectedChildCalls.length === 0, 'stale unexpected child calls: ' + JSON.stringify(unexpectedChildCalls))
      } finally {
        childGate.resolve()
        state.step2Release.resolve()
        if (settings !== null && settings !== undefined && typeof settings.setSession === 'function') {
          try { settings.setSession(sessionId, { enabled: true }) } catch { /* session may be leaving */ }
        }
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 8. Delayed real start using existing P3 evidence ────────────────
    await scenario('delayed-start', async (details) => {
      const sessionId = 'de-entry-delay-' + id
      const handle = await createAgent(sessionId, 'delayed-start')
      const parent = handle.agent
      details.parentSessionId = sessionId
      const childMarker = 'DE_CHILD_DELAY_' + id
      addChildPrompt(childMarker, 'DE_CHILD_DONE_DELAY_' + id)
      const state = { callId: null, entered: deferred(), release: deferred(), targetWrapped: 0 }
      const h = addHandler(sessionId, async function* ({ n }) {
        if (n === 0) {
          state.callId = 'de-delayed-call-' + randomUUID()
          yield* emitToolCall(state.callId, 'orchestrator', {
            role: 'explorer', intent: 'spawn', prompt: childMarker,
            description: 'DE_DELAY_DESCRIPTION_' + id, waitMode: 'background',
          })
          return
        }
        yield* emitText('DE_PARENT_FINAL_DELAY_' + id + '_' + n)
      })
      const subagents = (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined) ?? ctx.subagents
      const hadOwnStart = Object.hasOwn(subagents, 'startActivation')
      const originalStart = subagents.startActivation
      let patched = false
      try {
        await waitFor(() => getTool(parent, 'orchestrator') !== undefined, SETTLE_TIMEOUT_MS, 'delay: orchestrator registration')
        const wrapper = async function (spec) {
          const promptText = JSON.stringify(spec?.prompt ?? '') + ' ' + String(spec?.label ?? '')
          if (state.targetWrapped === 0 && promptText.includes(childMarker)) {
            state.targetWrapped = 1
            state.entered.resolve()
            await withTimeout(state.release.promise, DELAYED_FLOW_TIMEOUT_MS, 'delay: wrapper release')
          }
          return originalStart.call(this, spec)
        }
        try {
          subagents.startActivation = wrapper
          patched = true
        } catch (error) {
          failures.push('delayed-start: could not install one-call host start wrapper: ' + errorMessage(error))
          throw error
        }
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const resultIndex = observed.results.length
        const startIndex = observed.starts.length
        followup(parent, 'DE_PARENT_PROMPT_DELAY_' + id)
        await withTimeout(state.entered.promise, FLOW_TIMEOUT_MS, 'delay: host startActivation wrapper entry')
        const callId = state.callId
        const midRecords = evidenceFor(sessionId, callId, evIndex)
        expect(evidenceOfType(midRecords, 'entry.observed', { callId }).length === 1,
          'delayed-start: entry.observed missing while host start is delayed')
        const midRequested = evidenceOfType(midRecords, 'dispatch.requested', { callId })
        expectCount(midRequested, 1, 'delayed-start pre-start dispatch.requested')
        const midPhases = evidenceOfType(midRecords, 'dispatch.phase', { callId }).map(record => record.state)
        expect(midPhases.filter(value => value === 'start-confirmed').length === 0,
          'delayed-start: start-confirmed appeared before the real start: ' + JSON.stringify(midPhases))
        const midReturned = evidenceOfType(midRecords, 'entry.result', { callId })
        expect(midReturned.length === 0, 'delayed-start: entry.result appeared before host start/return')
        expect(startsForParent(sessionId, startIndex).length === 0, 'delayed-start: subagent/start occurred before release')
        expect(sessionEventsSince(sessionId, eventIndex, 'tool/result').filter(event => eventMessageId(event) === callId).length === 0,
          'delayed-start: tool result settled before the host start was allowed')
        expect(hostResultOf(sessionId, callId) === undefined, 'delayed-start: host tools/result present before release')
        details.atDelay = {
          requested: midRequested.length,
          phases: midPhases,
          entryObserved: evidenceOfType(midRecords, 'entry.observed', { callId }).length,
          entryResult: midReturned.length,
          starts: startsForParent(sessionId, startIndex).length,
        }
        state.release.resolve()
        await waitFor(() => startsForParent(sessionId, startIndex).length === 1, SETTLE_TIMEOUT_MS, 'delayed-start: real subagent/start after release')
        await idle(parent, DELAYED_FLOW_TIMEOUT_MS)
        await waitFor(() => observed.ends.some(info => info.parentSessionId === sessionId && info.id === startsForParent(sessionId, startIndex)[0]?.id),
          SETTLE_TIMEOUT_MS, 'delayed-start: child end').catch(() => {})
        await delay(30)
        await idle(parent, DELAYED_FLOW_TIMEOUT_MS).catch(() => {})
        const records = evidenceFor(sessionId, callId, evIndex)
        checkEnteredCall(sessionId, callId, callId, 'native', evIndex, startIndex, { resultStatus: 'accepted' })
        const phases = evidenceOfType(records, 'dispatch.phase', { callId })
        const phaseStates = phases.map(record => record.state)
        const requested = evidenceOfType(records, 'dispatch.requested', { callId })
        expectCount(requested, 1, 'delayed-start final dispatch.requested')
        expect(startsForParent(sessionId, startIndex).length === 1, 'delayed-start: expected exactly one start')
        const startEvent = startsForParent(sessionId, startIndex)[0]
        expect(phaseStates.includes('start-confirmed') && phaseStates.includes('returned'), 'delayed-start: missing final P3 phases: ' + JSON.stringify(phaseStates))
        const preflight = phases.find(record => record.state === 'preflight')
        const confirmed = phases.find(record => record.state === 'start-confirmed')
        const returned = phases.find(record => record.state === 'returned')
        expect(preflight !== undefined && confirmed !== undefined && returned !== undefined,
          'delayed-start: preflight/start-confirmed/returned phase set incomplete')
        if (preflight !== undefined) {
          const reqIndex = records.indexOf(requested[0])
          const preIndex = records.indexOf(preflight)
          const confIndex = records.indexOf(confirmed)
          const retIndex = records.indexOf(returned)
          expect(preIndex >= 0 && reqIndex > preIndex && confIndex > reqIndex && retIndex > confIndex,
            'delayed-start: P3 evidence order not preflight < requested < start-confirmed < returned; order=' + JSON.stringify(records.map(r => r.type + ':' + (r.state ?? ''))))
        }
        expect(confirmed?.childId === startEvent?.id, 'delayed-start: start-confirmed childId != real start id')
        details.afterRelease = {
          requested: requested.length,
          phases: phaseStates,
          starts: startsForParent(sessionId, startIndex).length,
          startId: startEvent?.id ?? null,
          confirmedChildId: confirmed?.childId ?? null,
          verifiedStart: confirmed?.childId === startEvent?.id,
        }
        details.checks = { oneRequest: true, oneStart: true, delayedUntilRealStart: true, noDuplicate: true }
        expect(unexpectedChildCalls.length === 0, 'delayed-start unexpected child calls: ' + JSON.stringify(unexpectedChildCalls))
      } finally {
        state.release.resolve()
        if (patched) {
          if (hadOwnStart) subagents.startActivation = originalStart
          else delete subagents.startActivation
        }
        await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    // ── 9. Native workspace status: real schema, metadata, aggressive gate ──
    await scenario('native-workspace-status', async (details) => {
      const sessionId = 'de-entry-native-workspace-status-' + id
      const fixtureDir = 'delegation-entry-workspace-status-' + id
      const presentPath = fixtureDir + '/present.txt'
      const missingPath = fixtureDir + '/missing.txt'
      const traversalPath = '../delegation-entry-outside-workspace-' + id
      const childMarker = 'DE_CHILD_WORKSPACE_STATUS_' + id
      const childGate = deferred()
      addChildPrompt(childMarker, 'DE_CHILD_DONE_WORKSPACE_STATUS_' + id, childGate)
      await mkdir(join(process.cwd(), fixtureDir), { recursive: true })
      await writeFile(join(process.cwd(), fixtureDir, 'present.txt'),
        'delegation-entry workspace status fixture ' + id + '\n')
      const initialConfig = JSON.parse(JSON.stringify(configStore.current()))
      const aggressiveConfig = JSON.parse(JSON.stringify(initialConfig))
      aggressiveConfig.delegationStrategy = 'aggressive'
      let configChanged = false
      let handle
      const state = {
        noPathsCallId: null,
        withPathsCallId: null,
        extraKeyCallId: null,
        traversalCallId: null,
        shellCallId: null,
        delegateCallId: null,
        activeStatusCallId: null,
        sawPwsh: false,
      }
      const h = addHandler(sessionId, async function* ({ n, call, options }) {
        if (n === 0) {
          const names = toolNamesOf(options?.tools)
          expect(names.includes('slim_auto_workspace_status'),
            'native workspace status: real model host tools lack slim_auto_workspace_status: ' + JSON.stringify(names))
          expect(names.includes('slim_auto_delegate') && names.includes('orchestrator'),
            'native workspace status: real model host tools lack the delegation entries: ' + JSON.stringify(names))
          checkWorkspaceStatusSchema(options?.tools?.find(tool => tool.name === 'slim_auto_workspace_status'), 'native workspace status')
          state.noPathsCallId = 'de-native-workspace-status-noargs-' + randomUUID()
          yield* emitToolCall(state.noPathsCallId, 'slim_auto_workspace_status', {})
          return
        }
        if (n === 1) {
          state.withPathsCallId = 'de-native-workspace-status-paths-' + randomUUID()
          yield* emitToolCall(state.withPathsCallId, 'slim_auto_workspace_status', { paths: [presentPath, missingPath] })
          return
        }
        if (n === 2) {
          state.extraKeyCallId = 'de-native-workspace-status-extra-' + randomUUID()
          yield* emitToolCall(state.extraKeyCallId, 'slim_auto_workspace_status', { paths: [presentPath], cwd: process.cwd() })
          return
        }
        if (n === 3) {
          state.traversalCallId = 'de-native-workspace-status-traversal-' + randomUUID()
          yield* emitToolCall(state.traversalCallId, 'slim_auto_workspace_status', { paths: [traversalPath] })
          return
        }
        if (n === 4) {
          state.sawPwsh = call.tools.includes('pwsh')
          state.shellCallId = 'de-native-workspace-status-pwsh-' + randomUUID()
          yield* emitToolCall(state.shellCallId, 'pwsh', {
            description: 'Probe that aggressive delegation blocks pwsh',
            command: 'echo DE_SHELL_SHOULD_NOT_RUN_' + id,
          })
          return
        }
        if (n === 5) {
          state.delegateCallId = 'de-native-workspace-status-handoff-' + randomUUID()
          yield* emitToolCall(state.delegateCallId, 'orchestrator', {
            role: 'explorer', intent: 'spawn', prompt: childMarker, scope: [presentPath],
            waitMode: 'background', description: 'DE_WORKSPACE_STATUS_HANDOFF_' + id,
          })
          return
        }
        if (n === 6) {
          state.activeStatusCallId = 'de-native-workspace-status-active-' + randomUUID()
          yield* emitToolCall(state.activeStatusCallId, 'slim_auto_workspace_status', { paths: [presentPath, missingPath] })
          return
        }
        yield* emitText('DE_PARENT_FINAL_NATIVE_WORKSPACE_STATUS_' + id + '_' + n)
      })
      try {
        await pluginEntry.update({ config: aggressiveConfig })
        configChanged = true
        await waitFor(() => configStore.current().delegationStrategy === 'aggressive',
          SETTLE_TIMEOUT_MS, 'native workspace status: aggressive strategy applied')
        handle = await createAgent(sessionId, 'native-workspace-status')
        const parent = handle.agent
        details.parentSessionId = sessionId
        await waitFor(() => getTool(parent, 'slim_auto_workspace_status') !== undefined
          && getTool(parent, 'slim_auto_delegate') !== undefined
          && getTool(parent, 'orchestrator') !== undefined,
        SETTLE_TIMEOUT_MS, 'native workspace status: root tool registration')
        const evIndex = observed.evidence.length
        const startIndex = observed.starts.length
        const createdIndex = observed.created.length
        followup(parent, 'DE_PARENT_PROMPT_WORKSPACE_STATUS_' + id)
        await waitFor(() => h.calls >= 8, FLOW_TIMEOUT_MS, 'native workspace status: final model step')
        await idle(parent)
        expect(state.sawPwsh,
          'native workspace status: real model tools did not expose pwsh for the aggressive gate proof')
        expect(endsForParent(sessionId, startIndex).length === 0,
          'native workspace status: handoff child ended before the active occupancy status was inspected')

        const noPathsHost = hostResultOf(sessionId, state.noPathsCallId)
        const noPathsValue = checkWorkspaceStatusValue(noPathsHost, 'native workspace status no paths', [])
        expect(Array.isArray(noPathsValue?.occupancy?.reservations) && noPathsValue.occupancy.reservations.length === 0,
          'native workspace status: no-paths query did not report empty same-root occupancy before a handoff: ' + JSON.stringify(noPathsValue?.occupancy))
        expect(String(noPathsHost?.contentText ?? '').includes('"tool": "slim_auto_workspace_status"'),
          'native workspace status: rendered result omits the worktree identity: ' + String(noPathsHost?.contentText ?? '').slice(0, 300))

        const withPathsHost = hostResultOf(sessionId, state.withPathsCallId)
        const withPathsValue = checkWorkspaceStatusValue(withPathsHost, 'native workspace status with paths', [presentPath, missingPath])
        expect(Array.isArray(withPathsValue?.occupancy?.reservations) && withPathsValue.occupancy.reservations.length === 0,
          'native workspace status: with-paths query reported a task before any handoff: ' + JSON.stringify(withPathsValue?.occupancy?.reservations))
        expect(Array.isArray(withPathsValue?.occupancy?.paths)
          && withPathsValue.occupancy.paths.every(entry => entry?.status === 'checked'
            && Array.isArray(entry.matches) && entry.matches.length === 0),
        'native workspace status: requested paths reported unexpected own occupancy before a handoff: ' + JSON.stringify(withPathsValue?.occupancy?.paths))
        const fsEntries = Array.isArray(withPathsValue?.worktree?.occupancy?.entries) ? withPathsValue.worktree.occupancy.entries : []
        const presentEntry = fsEntries.find(entry => entry?.path === presentPath)
        const missingEntry = fsEntries.find(entry => entry?.path === missingPath)
        expect(presentEntry?.status === 'present' && presentEntry?.exists === true && presentEntry?.type === 'file'
          && typeof presentEntry?.size === 'number' && presentEntry.size > 0,
        'native workspace status: fixture file metadata is not useful: ' + JSON.stringify(presentEntry))
        expect(missingEntry?.status === 'absent' && missingEntry?.exists === false,
          'native workspace status: missing fixture path was not reported absent: ' + JSON.stringify(missingEntry))

        const extraHost = hostResultOf(sessionId, state.extraKeyCallId)
        const extraValue = extraHost?.value
        expect(extraHost?.isError === false && extraValue?.status === 'failed'
          && extraValue?.code === 'INVALID_ARGUMENT' && extraValue?.field === 'paths'
          && typeof extraValue?.message === 'string' && extraValue.message.includes('only the optional paths array')
          && typeof extraValue?.nextAction === 'string' && extraValue.nextAction.length > 0
          && extraValue?.worktree === undefined,
        'native workspace status: extra cwd key was not a structured refusal: '
          + JSON.stringify({ isError: extraHost?.isError, value: extraValue }))
        const traversalHost = hostResultOf(sessionId, state.traversalCallId)
        const traversalValue = traversalHost?.value
        expect(traversalHost?.isError === false && traversalValue?.status === 'failed'
          && traversalValue?.code === 'INVALID_ARGUMENT' && traversalValue?.field === 'paths'
          && typeof traversalValue?.message === 'string' && traversalValue.message.includes('paths[0]')
          && traversalValue.message.includes('parent-traversal')
          && typeof traversalValue?.nextAction === 'string' && traversalValue.nextAction.length > 0
          && traversalValue?.worktree === undefined,
        'native workspace status: literal relative path validation did not refuse traversal: '
          + JSON.stringify({ isError: traversalHost?.isError, value: traversalValue }))

        const shellHost = hostResultOf(sessionId, state.shellCallId)
        const denialText = String(shellHost?.errorMessage ?? '') + '\n' + String(shellHost?.contentText ?? '')
        expect(shellHost !== undefined && shellHost.isError === true,
          'native workspace status: same-turn pwsh attempt was not blocked: '
            + JSON.stringify({ isError: shellHost?.isError, value: shellHost?.value, errorMessage: shellHost?.errorMessage }))
        expect(denialText.includes('aggressive delegation is active')
          && /Do not (?:run|use) pwsh/.test(denialText) && denialText.includes('slim_auto_delegate')
          && denialText.includes('slim_auto_workspace_status')
          && denialText.includes('does not satisfy the aggressive-delegation handoff'),
        'native workspace status: pwsh denial was not the aggressive gate with read-only status advice: ' + denialText.slice(0, 1200))
        expect(!String(shellHost?.contentText ?? '').includes('DE_SHELL_SHOULD_NOT_RUN_' + id),
          'native workspace status: blocked pwsh command unexpectedly executed')
        expect(observed.evidence.slice(evIndex).filter(record => record.type === 'dispatch.requested'
          && record.sessionId === sessionId).length === 1
          && observed.evidence.slice(evIndex).find(record => record.type === 'dispatch.requested'
            && record.sessionId === sessionId)?.callId === state.delegateCallId,
        'native workspace status: a status query produced delegation/dispatch evidence')

        const delegateHost = hostResultOf(sessionId, state.delegateCallId)
        const receipt = delegateHost?.value
        expect(delegateHost?.isError === false && receipt?.status === 'accepted'
          && typeof receipt?.childId === 'string' && receipt.childId.length > 0
          && typeof receipt?.taskId === 'string' && receipt.taskId.length > 0,
        'native workspace status: background handoff did not return an accepted receipt: '
          + JSON.stringify({ isError: delegateHost?.isError, value: receipt }))
        const starts = startsForParent(sessionId, startIndex)
        expect(starts.length === 1 && starts[0]?.id === receipt?.childId,
          'native workspace status: exactly one real handoff child start expected: ' + JSON.stringify(starts.map(item => item.id)))
        const handoffChildren = observed.created.slice(createdIndex).filter(item => item.parentSession === sessionId)
        expect(handoffChildren.length === 1,
          'native workspace status: handoff child creation count = ' + handoffChildren.length + ', expected 1')

        const activeHost = hostResultOf(sessionId, state.activeStatusCallId)
        const activeValue = checkWorkspaceStatusValue(activeHost, 'native workspace status active handoff', [presentPath, missingPath])
        const reservations = Array.isArray(activeValue?.occupancy?.reservations) ? activeValue.occupancy.reservations : []
        const reservation = reservations.find(item => item?.taskId === receipt?.taskId)
        expect(reservations.length === 1 && reservation?.role === 'explorer' && reservation?.phase === 'claimed'
          && reservation?.childId === receipt?.childId,
        'native workspace status: active accepted handoff is missing from app-layer occupancy: ' + JSON.stringify(reservations))
        const activePaths = Array.isArray(activeValue?.occupancy?.paths) ? activeValue.occupancy.paths : []
        const presentOccupancy = activePaths.find(entry => entry?.path === presentPath)
        expect(presentOccupancy?.status === 'checked' && Array.isArray(presentOccupancy?.matches)
          && presentOccupancy.matches.some(match => match?.owner === 'own' && match?.kind === 'scope'
            && match?.taskId === receipt?.taskId && match?.role === 'explorer' && match?.phase === 'claimed'
            && match?.childId === receipt?.childId),
        'native workspace status: scoped active handoff did not own the requested path: ' + JSON.stringify(presentOccupancy))
        const missingOccupancy = activePaths.find(entry => entry?.path === missingPath)
        expect(missingOccupancy?.status === 'checked' && Array.isArray(missingOccupancy?.matches)
          && missingOccupancy.matches.length === 0,
        'native workspace status: unscoped sibling path reported an owner: ' + JSON.stringify(missingOccupancy))

        await waitFor(() => childToolCalls.some(entry => entry.marker === childMarker),
          SETTLE_TIMEOUT_MS, 'native workspace status: held child model call')
        const childCall = childToolCalls.find(entry => entry.marker === childMarker)
        expect(childCall !== undefined && !childCall.tools.includes('slim_auto_workspace_status'),
          'native workspace status: root-only status tool leaked into child model tools: ' + JSON.stringify(childCall?.tools))
        expect(childCall !== undefined && childCall.tools.includes('report_to_parent'),
          'native workspace status: held explorer child lost its expected report_to_parent tool: ' + JSON.stringify(childCall?.tools))

        let pwshAllowedAfterHandoff = null
        if (typeof ctx.tools.checkGuards === 'function') {
          const afterHandoff = ctx.tools.checkGuards({
            agent: parent, name: 'pwsh',
            arguments: { description: 'Probe the post-handoff gate state', command: 'echo DE_GATE_AFTER_HANDOFF_' + id },
          })
          pwshAllowedAfterHandoff = afterHandoff === undefined
          expect(afterHandoff === undefined,
            'native workspace status: accepted handoff did not unlock same-turn pwsh in the gate: ' + JSON.stringify(afterHandoff))
        }
        expect(startsForParent(sessionId, startIndex).length === 1,
          'native workspace status: a read-only status query created a new child')

        const git = withPathsValue?.worktree?.git
        details.shell = { name: 'pwsh', blockedBeforeHandoff: shellHost?.isError === true }
        details.handoffStatus = receipt?.status ?? null
        details.activeReservations = reservations
        details.childToolNames = childCall?.tools ?? null
        details.worktree = git === undefined ? null : {
          status: git.status ?? null, reason: git.reason ?? null, enforcement: git.enforcement ?? null, clean: git.clean ?? null,
        }
        details.checks = {
          nativeSchemaChecked: true,
          optionalPathsWithoutArguments: true,
          structuredInvalidRefusals: 2,
          presentAndAbsentMetadata: true,
          worktreeClean: git?.clean ?? null,
          statusAllowedBeforeHandoff: withPathsValue !== undefined,
          sameTurnPwshBlocked: shellHost?.isError === true,
          acceptedHandoff: receipt?.status === 'accepted',
          activeOccupancyVisible: reservation !== undefined,
          childToolsOmitStatus: childCall !== undefined && !childCall.tools.includes('slim_auto_workspace_status'),
          statusQueriesCreatedNoChild: starts.length === 1,
          pwshAllowedAfterHandoff,
        }

        childGate.resolve()
        await waitFor(() => observed.ends.some(info => info.parentSessionId === sessionId && info.id === receipt?.childId),
          SETTLE_TIMEOUT_MS, 'native workspace status: child end after release').catch(() => {})
        await delay(30)
        await idle(parent).catch(() => {})
      } finally {
        childGate.resolve()
        if (handle !== undefined) await disposeHandle(handles.find(entry => entry.handle === handle))
        if (configChanged) {
          try {
            await pluginEntry.update({ config: JSON.parse(JSON.stringify(initialConfig)) })
            await waitFor(() => configStore.current().delegationStrategy === initialConfig.delegationStrategy,
              SETTLE_TIMEOUT_MS, 'native workspace status: config restored')
          } catch (error) {
            failures.push('native workspace status config restore: ' + errorMessage(error))
          }
        }
      }
    })

    // ── 10. Official PTC run_code SDK: read-only workspace status ───────
    await scenario('ptc-workspace-status', async (details) => {
      const sessionId = 'de-entry-ptc-workspace-status-' + id
      const fixtureDir = 'delegation-entry-ptc-workspace-status-' + id
      const presentPath = fixtureDir + '/present.txt'
      const missingPath = fixtureDir + '/missing.txt'
      await mkdir(join(process.cwd(), fixtureDir), { recursive: true })
      await writeFile(join(process.cwd(), fixtureDir, 'present.txt'),
        'delegation-entry ptc workspace status fixture ' + id + '\n')
      plannedPtc.add(sessionId)
      usePtcWrapper = true
      let handle
      const state = { outerCallId: null }
      const code = [
        'const noPaths = await tools.slim_auto_workspace_status({})',
        'inspect(noPaths)',
        'const withPaths = await tools.slim_auto_workspace_status(' + JSON.stringify({ paths: [presentPath, missingPath] }) + ')',
        'inspect(withPaths)',
      ].join('\n')
      const h = addHandler(sessionId, async function* ({ n, call, options }) {
        if (n === 0) {
          expect(call.tools.length === 1 && call.tools[0] === 'run_code',
            'ptc workspace status: real model tools are not PTC-only: ' + JSON.stringify(call.tools))
          const systemText = options.messages.filter(message => message.role === 'system')
            .map(message => contentText(message.content)).join('\n')
          checkWorkspaceStatusSdk(systemText, 'ptc workspace status')
          state.outerCallId = 'de-ptc-workspace-status-' + randomUUID()
          yield* emitToolCall(state.outerCallId, 'run_code', { code, description: 'delegation-entry PTC workspace status' })
          return
        }
        yield* emitText('DE_PARENT_FINAL_PTC_WORKSPACE_STATUS_' + id + '_' + n)
      })
      try {
        handle = await createAgent(sessionId, 'ptc-workspace-status')
        const parent = handle.agent
        details.parentSessionId = sessionId
        const names = toolNamesFor(parent)
        expect(names.length === 1 && names[0] === 'run_code', 'ptc workspace status: visible root tools = ' + JSON.stringify(names))
        try {
          const bindings = ptcRegistry.bindings(parent).map(tool => tool.name)
          expect(bindings.includes('slim_auto_workspace_status'),
            'ptc workspace status: official root lacks slim_auto_workspace_status binding: ' + JSON.stringify(bindings))
        } catch (error) { failures.push('ptc workspace status bindings read: ' + errorMessage(error)) }
        const evIndex = observed.evidence.length
        const eventIndex = observed.events.length
        const startIndex = observed.starts.length
        const createdIndex = observed.created.length
        followup(parent, 'DE_PARENT_PROMPT_PTC_WORKSPACE_STATUS_' + id)
        await waitFor(() => h.calls >= 2, FLOW_TIMEOUT_MS, 'ptc workspace status: final model call')
        await idle(parent)
        const outerCallId = state.outerCallId
        const starts = sessionEventsSince(sessionId, eventIndex, 'tool/ptc-dispatch-start')
          .filter(event => event.data?.name === 'slim_auto_workspace_status' && event.data?.rootCallId === outerCallId)
        const settles = sessionEventsSince(sessionId, eventIndex, 'tool/ptc-dispatch')
          .filter(event => event.data?.name === 'slim_auto_workspace_status' && event.data?.rootCallId === outerCallId)
        expectCount(starts, 2, 'ptc workspace status inner dispatch-start')
        expectCount(settles, 2, 'ptc workspace status inner dispatch settle')
        const innerIds = starts.map(event => event.data?.subCallId)
        expect(innerIds.length === 2 && new Set(innerIds).size === 2
          && innerIds.every(value => typeof value === 'string' && value.length > 0 && value !== outerCallId),
        'ptc workspace status: inner ids are missing or not distinct: ' + JSON.stringify(innerIds))
        expect(starts.every(event => event.data?.parentCallId === outerCallId && event.data?.rootCallId === outerCallId),
          'ptc workspace status: inner dispatch parent/root ids do not equal the host outer id')
        expect(settles.every(event => innerIds.includes(event.data?.subCallId) && event.data?.isError === false),
          'ptc workspace status: inner dispatch settle was missing or an error')
        const outerResult = sessionEventsSince(sessionId, eventIndex, 'tool/result').find(event => eventMessageId(event) === outerCallId)
        expect(outerResult !== undefined && outerResult.data?.message?.isError !== true,
          'ptc workspace status: outer run_code did not settle successfully')
        const noPathsValue = checkWorkspaceStatusValue(
          hostResultOf(sessionId, innerIds[0]), 'ptc workspace status no paths', [])
        const withPathsValue = checkWorkspaceStatusValue(
          hostResultOf(sessionId, innerIds[1]), 'ptc workspace status paths', [presentPath, missingPath])
        expect(Array.isArray(noPathsValue?.occupancy?.reservations) && noPathsValue.occupancy.reservations.length === 0
          && Array.isArray(noPathsValue?.occupancy?.paths) && noPathsValue.occupancy.paths.length === 0,
        'ptc workspace status: no-paths query did not report empty app-layer occupancy: ' + JSON.stringify(noPathsValue?.occupancy))
        expect(Array.isArray(withPathsValue?.occupancy?.reservations) && withPathsValue.occupancy.reservations.length === 0
          && Array.isArray(withPathsValue?.occupancy?.paths) && withPathsValue.occupancy.paths.length === 2
          && withPathsValue.occupancy.paths.every(entry => entry?.status === 'checked'
            && Array.isArray(entry.matches) && entry.matches.length === 0),
        'ptc workspace status: with-paths query did not report empty checked app-layer occupancy: ' + JSON.stringify(withPathsValue?.occupancy))
        const fsEntries = Array.isArray(withPathsValue?.worktree?.occupancy?.entries) ? withPathsValue.worktree.occupancy.entries : []
        const presentEntry = fsEntries.find(entry => entry?.path === presentPath)
        const missingEntry = fsEntries.find(entry => entry?.path === missingPath)
        expect(presentEntry?.status === 'present' && presentEntry?.exists === true && presentEntry?.type === 'file'
          && typeof presentEntry?.size === 'number' && presentEntry.size > 0,
        'ptc workspace status: fixture file metadata is not useful: ' + JSON.stringify(presentEntry))
        expect(missingEntry?.status === 'absent' && missingEntry?.exists === false,
          'ptc workspace status: missing fixture path was not reported absent: ' + JSON.stringify(missingEntry))
        expect(startsForParent(sessionId, startIndex).length === 0,
          'ptc workspace status: status query started a real child: ' + JSON.stringify(startsForParent(sessionId, startIndex).map(item => item.id)))
        expect(observed.created.slice(createdIndex).filter(item => item.parentSession === sessionId).length === 0,
          'ptc workspace status: status query created a child agent')
        expect(observed.evidence.slice(evIndex).filter(record => record.type === 'dispatch.requested'
          && record.sessionId === sessionId).length === 0,
        'ptc workspace status: status query produced a delegation dispatch request')
        const git = withPathsValue?.worktree?.git
        details.outerCallId = outerCallId
        details.innerCallIds = innerIds
        details.worktree = git === undefined ? null : {
          status: git.status ?? null, reason: git.reason ?? null, enforcement: git.enforcement ?? null, clean: git.clean ?? null,
        }
        details.checks = {
          ptcSdkChecked: true,
          dispatchStartCount: starts.length,
          dispatchSettleCount: settles.length,
          optionalPaths: true,
          presentAndAbsentMetadata: true,
          worktreeClean: git?.clean ?? null,
          noChildFromStatusQueries: true,
        }
      } finally {
        usePtcWrapper = false
        if (handle !== undefined) await disposeHandle(handles.find(entry => entry.handle === handle))
      }
    })

    expect(unexpectedChildCalls.length === 0, 'unexpected child model calls: ' + JSON.stringify(unexpectedChildCalls))
  } catch (error) {
    failures.push('probe-delegation-entry setup: ' + errorMessage(error))
  } finally {
    disposed = true
    for (const entry of handles) {
      if (!entry.disposed) await disposeHandle(entry)
    }
    for (const fn of teardown.reverse()) {
      try { fn() } catch (error) { failures.push('probe-delegation-entry cleanup: ' + errorMessage(error)) }
    }
    if (typeof ptcRootLift === 'function') {
      try { ptcRootLift() } catch (error) { failures.push('probe-delegation-entry ptc root cleanup: ' + errorMessage(error)) }
    }
    if (ptcScope !== undefined) {
      try { await withTimeout(ptcScope.dispose(), DISPOSE_TIMEOUT_MS, 'ptc probe scope dispose') } catch (error) { failures.push('probe-delegation-entry ptc scope dispose: ' + errorMessage(error)) }
    }
  }

  return {
    pass: failures.length === 0,
    probe: 'delegation-entry',
    hostVersion: HOST_VERSION,
    scenarios: scenarioResults,
    counts: {
      evidence: observed.evidence.length,
      subagentStarts: observed.starts.length,
      subagentEnds: observed.ends.length,
      toolsResults: observed.results.length,
      toolsChanges: observed.changes.length,
      sessionEvents: observed.events.length,
      modelCalls: mockCalls.length,
    },
    unexpectedChildCalls,
    failures,
  }
}
