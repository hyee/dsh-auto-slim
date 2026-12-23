/**
 * Stage-1 delegation dispatcher used by the orchestrator tool.
 *
 * `execute(parent, args, signal)` resolves one delegation request to a plain
 * JSON result. A first dispatch (or one pipeline stage) reads the live config,
 * resolves the role route chain, resolves effort per candidate, reserves a
 * task in the registry, pre-claims each generated child id before the host
 * `startActivation()`, and waits for the real activation result. Up to three
 * configured fallbacks are tried after preflight or runtime failures, but
 * never after cancellation, and a child that settled with a non-retryable
 * terminal reason is reported as failed rather than silently completed.
 *
 * A request carrying `childId` is a continuation: the registry record must
 * confirm the same parent session and role, the current role route must still
 * resolve to the child's recorded provider/model, and only the increment
 * prompt is sent through the host `sendMessage()`. A changed reasoning effort
 * is moved on the same child with `subagents.selectModel()` after the
 * continuation is registered; a changed provider/model (or permissions) is
 * refused instead. Continuations never spawn a replacement silently and only
 * report `accepted` (never `completed`).
 * Before sending, the registry registers a fresh execution task for that same
 * child (`resume()`), inheriting the original cwd and write scope (an explicit
 * non-empty scope may only narrow it). `accepted` only means the increment was
 * queued: the execution lock stays active until a real `subagent/start` and
 * `subagent/end` pair for this child and parent shares one runId. Late or
 * mismatched events never release the lock, and a refused or aborted send
 * rolls the continuation task back to the previous identity/selection.
 * `inheritContext: true` is refused: every child receives a complete,
 * self-contained task and no parent history is copied.
 *
 * Completion is cross-checked against the real `subagent/start` and
 * `subagent/end` pair (one child id, one parent session, one shared runId,
 * matching activation stopReason) observed through temporary `ctx.on`
 * listeners installed before startActivation() and removed on every path.
 * Missing, late, or mismatched evidence never yields `completed`.
 *
 * A write-capable role (anything outside READ_ONLY_ROLES) that already
 * started and then failed is retried only when that lifecycle pair is
 * verified AND its recorded `tool/call` events contain no side-effecting or
 * unknown tool; otherwise automatic re-dispatch is refused. Preflight
 * failures and start rejections never started a child and may fall back.
 *
 * Pipeline stages run serially from a fresh config read, receive only the
 * previous stage's text result as input, and stop at the first failure. Every
 * emitted route uses the existing `roleRoutes` / `rolePrompt` / `resolveEffort`
 * modules; this dispatcher itself writes no request state and installs no
 * `agent/request` listener.
 *
 * Registry boundary (lib/task-registry.js):
 *   - `reserve()` returns the same handle while the same task is active. This
 *     dispatcher tracks active task ids synchronously: a duplicate call never
 *     claims, starts, finishes, or releases the active task.
 *     Such a duplicate returns `status: 'accepted'` with
 *     `code: 'TASK_IN_PROGRESS'` rather than a second child.
 *   - One active task admits one claimed child. After a started child ends
 *     with an error, this dispatcher finishes that task as failed and reserves
 *     a fresh task before the fallback child is claimed. After a failed start,
 *     `forget(childId)` releases the task and a fresh task is reserved before
 *     the next claim. The effort resolver keeps the first task id of the stage
 *     as its `taskId`, so all candidates of one stage share it.
 *   - Finished/aborted/failed tasks keep the child claim lookup-able for
 *     continuation; each continuation registers its own `resume()` task lock
 *     and finishes it when the child's resumed run reaches a terminal state.
 */
import { randomUUID } from 'node:crypto'
import { resolveEffort } from './effort.js'
import { activeSchemeOf } from './normalize-config.js'
import { READ_ONLY_ROLES, roleGuidance, rolePrompt, roleRoutes } from './roles.js'
import {
  awaitActivation,
  discardActivation,
  inspectActivationHandle,
  isChildLifecycleEvent,
  observeChildLifecycle,
  stopActivation,
  verifyChildTerminalEvidence,
} from './child-lifecycle.js'

const SPAWN_PROVIDER = 'spawn'
/** Primary route plus at most three configured fallbacks. */
const MAX_ATTEMPTS = 4
/** Previous pipeline output is context, not a transcript: keep it bounded. */
const PREVIOUS_RESULT_LIMIT = 8000
const PREVIOUS_RESULT_PREFIX = 'Previous stage result (use it as input only; do not repeat that work):'
const PREVIOUS_RESULT_TRUNCATED = '\n\n[previous stage result truncated]'
/**
 * Tools a write-capable child may have used and still be safe to retry
 * automatically. Anything else (writes, shell, MCP, unknown names) counts as
 * unverified side effects and blocks a runtime fallback.
 */
const RETRY_SAFE_TOOLS = new Set(['read', 'glob', 'grep'])

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function errorCode(error) {
  return error !== null && typeof error === 'object'
    && typeof error.code === 'string' && error.code.length > 0
    ? error.code
    : undefined
}

function errorMessage(error) {
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

function failedResult(code, message, extra = {}) {
  return { status: 'failed', ...extra, code, message }
}

function dispatchError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function abortInfo(signal) {
  if (signal.aborted !== true || signal.reason === undefined) return {}
  const reason = signal.reason
  const code = errorCode(reason)
  const message = errorMessage(reason)
  return {
    ...(code === undefined ? {} : { code }),
    ...(message.length === 0 ? {} : { message }),
  }
}

function readSelection(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { provider, model, reasoningEffort } = value
  if (!isNonEmptyString(provider) || !isNonEmptyString(model)) return undefined
  if (reasoningEffort !== undefined && !isNonEmptyString(reasoningEffort)) return undefined
  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

function outputText(output) {
  if (!Array.isArray(output)) return ''
  return output
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function truncatePrevious(text) {
  return text.length <= PREVIOUS_RESULT_LIMIT
    ? text
    : `${text.slice(0, PREVIOUS_RESULT_LIMIT)}${PREVIOUS_RESULT_TRUNCATED}`
}

function stageTaskText(previousText, prompt) {
  if (previousText.length === 0) return prompt
  return `${PREVIOUS_RESULT_PREFIX}\n${truncatePrevious(previousText)}\n\n${prompt}`
}

function labelFor(role, description) {
  if (typeof description !== 'string') return role
  const trimmed = description.trim()
  return trimmed.length > 0 ? trimmed : role
}

/** Read only the active scheme's custom guidance for this exact role. */
function roleCustomPrompt(config, role) {
  try {
    const scheme = activeSchemeOf(config)
    const assignment = scheme?.specialists?.[role]
    if (assignment === null || typeof assignment !== 'object') return ''
    return typeof assignment.prompt === 'string' ? assignment.prompt : ''
  } catch {
    return ''
  }
}

/**
 * Resolve the effective configuration for one parent session. Newer stores
 * merge the session-menu override over the global defaults; older/fake stores
 * without `effectiveConfig` fall back to `current()`.
 */
function effectiveConfigFor(store, sessionId) {
  if (typeof sessionId === 'string' && sessionId !== ''
    && typeof store.effectiveConfig === 'function') {
    const config = store.effectiveConfig(sessionId)
    if (config !== undefined && config !== null) return config
  }
  return store.current()
}

/** Current non-empty role guidance plus only the new increment; never the old task. */
function continuationTaskText(prompt, customPrompt) {
  const guidance = roleGuidance(customPrompt)
  return guidance === '' ? prompt : `${guidance}\n\nIncrement:\n${prompt}`
}

/** Choose a host-valid child name once, before claim and startActivation. */
function childNameFor(role, childId) {
  let base = String(role).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 20)
  if (!/^[a-z]/.test(base)) base = `agent-${base}`
  if (base.length > 20) base = base.slice(0, 20)
  const suffix = String(childId).replace(/[^a-z0-9]/g, '').slice(0, 8)
  return `${base}-${suffix}`.slice(0, 32)
}

function finishTask(task, status) {
  try {
    const result = task.finish(status)
    if (result !== null && (typeof result === 'object' || typeof result === 'function')
      && typeof result.then === 'function') {
      void Promise.resolve(result).catch(() => {})
    }
  } catch {
    // The host outcome already happened; registry bookkeeping cannot change it.
  }
}

function linkSignal(external) {
  const controller = new AbortController()
  if (external === undefined) return { controller, detach() {} }
  if (external === null || typeof external !== 'object'
    || typeof external.aborted !== 'boolean'
    || typeof external.addEventListener !== 'function'
    || typeof external.removeEventListener !== 'function') {
    throw new TypeError('signal must be an AbortSignal when supplied')
  }
  const onAbort = () => {
    controller.abort(external.reason ?? dispatchError('DISPATCH_ABORTED', 'dispatch was aborted'))
  }
  if (external.aborted) onAbort()
  else external.addEventListener('abort', onAbort, { once: true })
  return {
    controller,
    detach() {
      try {
        if (!external.aborted) external.removeEventListener('abort', onAbort)
      } catch {
        // A detaching listener must not turn a settled dispatch into a failure.
      }
    },
  }
}

/**
 * Temporarily observe one child's real lifecycle and tool events.
 *
 * The listeners are installed before startActivation() and released by
 * dispose() on every path. A failed installation makes the caller refuse to
 * start the child; missing event support must never silently pass.
 */
function createChildObservation(ctx, childId) {
  const unsafeToolNames = new Set()
  let unsafeToolActivity = false
  const observation = observeChildLifecycle(ctx, childId, {
    onSessionEvent(session, event) {
      if (session === null || typeof session !== 'object' || session.id !== childId) return
      if (event === null || typeof event !== 'object' || event.type !== 'tool/call') return
      const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined
      const name = data !== undefined && typeof data.name === 'string' ? data.name : undefined
      if (name !== undefined && RETRY_SAFE_TOOLS.has(name)) return
      unsafeToolActivity = true
      unsafeToolNames.add(name ?? '(unnamed)')
    },
  })
  if (observation.error !== undefined) return observation
  return {
    starts: observation.starts,
    ends: observation.ends,
    dispose: observation.dispose,
    get unsafeToolActivity() {
      return unsafeToolActivity
    },
    get unsafeToolNames() {
      return unsafeToolNames
    },
  }
}

/**
 * Validate the task handle returned by `registry.resume()`.
 * A continuation can always be rolled back before the host accepts the send.
 */
function isContinuationTask(task) {
  return task !== null && typeof task === 'object'
    && isNonEmptyString(task.id)
    && typeof task.finish === 'function'
    && typeof task.rollback === 'function'
}

/** Release a continuation task; a finish is the fallback if rollback refuses. */
function rollbackContinuation(task) {
  if (!isContinuationTask(task)) return false
  try {
    if (task.rollback() === true) return true
  } catch {
    // A throwing rollback must still not leave an execution lock behind.
  }
  finishTask(task, 'failed')
  return false
}

/**
 * Best-effort rollback of a host selection change made for a continuation.
 * A fresh signal is used because the caller's signal may be the reason for the
 * rollback. Returns false when the host cannot confirm the previous choice.
 */
async function restoreHostSelection(subagents, parent, childId, selection) {
  if (selection === undefined || subagents === null || typeof subagents !== 'object'
    || typeof subagents.selectModel !== 'function') return false
  try {
    await subagents.selectModel(
      childId,
      { ...selection },
      { kind: 'ancestor', agent: parent },
      new AbortController().signal,
    )
    return true
  } catch {
    return false
  }
}

function continuationTaskStatus(stopReason) {
  if (stopReason === 'completed') return 'completed'
  if (stopReason === 'aborted') return 'aborted'
  return 'failed'
}

/**
 * Watch the resumed execution of an existing child without blocking `accepted`.
 *
 * The accepted receipt only proves the increment was queued. The continuation
 * task stays active until a real start/end pair for this exact child and
 * parent shares one runId; late ends of earlier runs, mismatched parents, and
 * ends without an observed start never release it.
 */
function createContinuationObservation(ctx, childId, parentId, onTerminal) {
  const startedRunIds = new Set()
  const disposers = []
  let settled = false
  let disposed = false

  const dispose = () => {
    if (disposed) return
    disposed = true
    while (disposers.length > 0) {
      const disposer = disposers.pop()
      try {
        disposer()
      } catch {
        // Cleanup must not mask the continuation result.
      }
    }
  }
  const settle = stopReason => {
    if (settled) return
    settled = true
    dispose()
    onTerminal(stopReason)
  }
  const onStart = info => {
    if (settled || !isChildLifecycleEvent(info, childId, parentId)) return
    if (!isNonEmptyString(info.runId)) return
    startedRunIds.add(info.runId)
  }
  const onEnd = info => {
    if (settled || !isChildLifecycleEvent(info, childId, parentId)) return
    if (!isNonEmptyString(info.runId) || !startedRunIds.has(info.runId)) return
    startedRunIds.delete(info.runId)
    settle(typeof info.stopReason === 'string' ? info.stopReason : undefined)
  }

  try {
    for (const [name, listener] of [
      ['subagent/start', onStart],
      ['subagent/end', onEnd],
    ]) {
      const disposer = ctx.on(name, listener)
      if (typeof disposer === 'function') disposers.push(disposer)
    }
  } catch (error) {
    dispose()
    return { error }
  }
  return {
    dispose,
    get settled() {
      return settled
    },
  }
}

/**
 * Decide whether a started write-capable child may be retried on a fallback.
 * Only verified lifecycle events plus an observed absence of side-effecting
 * tool calls permit automatic re-dispatch.
 */
function writeRetrySafety(observation, parentId, expectedStopReason) {
  const evidence = verifyChildTerminalEvidence(observation, parentId, expectedStopReason, { parentLabel: 'dispatch' })
  if (!evidence.ok) {
    return {
      ok: false,
      code: 'SIDE_EFFECTS_UNVERIFIED',
      reason: `a write-capable child cannot be retried automatically because its side effects cannot be verified (${evidence.reason})`,
    }
  }
  if (observation.unsafeToolActivity) {
    const names = [...observation.unsafeToolNames].sort().join(', ')
    return {
      ok: false,
      code: 'SIDE_EFFECTS_OBSERVED',
      reason: `a write-capable child invoked tools that may already have changed files or state (${names || 'unnamed tool'}); automatic re-dispatch is refused`,
    }
  }
  return { ok: true }
}

/**
 * Create the stage-1 dispatcher.
 *
 * @param {object} ctx - Cordis context exposing the granted `subagents` and `llm` services.
 * @param {{ current(): object, effectiveConfig?(sessionId: string): object }} store - the plugin's config store.
 * @param {{ reserve: Function, lookup: Function, claim: Function, resume: Function, forget: Function }} registry - task registry.
 * @param {{ onJudge?: Function }} [options] - optional dynamic-effort judge usage hook.
 * @returns {{ execute: (parent: object, args: object, signal?: AbortSignal) => Promise<object>, dispose: () => Promise<void> }}
 */
export function createDispatcher(ctx, store, registry, options = {}) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
    throw new TypeError('createDispatcher: ctx must be a Cordis context')
  }
  if (typeof ctx.on !== 'function') {
    throw new TypeError('createDispatcher: ctx must expose on() to observe child lifecycle events')
  }
  if (store === null || typeof store !== 'object' || typeof store.current !== 'function') {
    throw new TypeError('createDispatcher: store must expose current()')
  }
  if (registry === null || typeof registry !== 'object'
    || typeof registry.reserve !== 'function' || typeof registry.lookup !== 'function'
    || typeof registry.claim !== 'function' || typeof registry.resume !== 'function'
    || typeof registry.forget !== 'function') {
    throw new TypeError('createDispatcher: registry must expose reserve(), lookup(), claim(), resume() and forget()')
  }
  const onJudge = options?.onJudge
  if (onJudge !== undefined && typeof onJudge !== 'function') {
    throw new TypeError('createDispatcher: options.onJudge must be a function when supplied')
  }

  let disposed = false
  let shutdown
  /** In-flight executions: { controller, done }. */
  const active = new Set()
  /** Task ids owned by an in-flight stage in this dispatcher. */
  const activeTaskIds = new Set()
  /** Continuation lifecycle watchers that outlive the accepted execute() call. */
  const pendingContinuations = new Set()

  function servicesFor(continuation) {
    let subagents
    let llm
    try {
      subagents = ctx.subagents
      llm = ctx.llm
    } catch (error) {
      return { error: failedResult('SERVICES_UNAVAILABLE', `host services could not be read: ${errorMessage(error)}`) }
    }
    if (continuation) {
      if (subagents === null || subagents === undefined || typeof subagents !== 'object'
        || typeof subagents.sendMessage !== 'function') {
        return { error: failedResult('SERVICES_UNAVAILABLE', 'ctx.subagents.sendMessage() is unavailable') }
      }
    } else if (subagents === null || subagents === undefined || typeof subagents !== 'object'
      || typeof subagents.startActivation !== 'function') {
      return { error: failedResult('SERVICES_UNAVAILABLE', 'ctx.subagents.startActivation() is unavailable') }
    }
    if (llm === null || llm === undefined || typeof llm !== 'object'
      || typeof llm.isModelInCatalog !== 'function' || typeof llm.resolveCallConfig !== 'function') {
      return { error: failedResult('SERVICES_UNAVAILABLE', 'ctx.llm model catalog services are unavailable') }
    }
    return { subagents, llm }
  }

  /** @returns {boolean | undefined} whether forget released the claim, or undefined on a throwing registry. */
  function forgetChild(childId) {
    try {
      return registry.forget(childId)
    } catch {
      return false
    }
  }

  /**
   * The host may have applied an effort change it could not confirm or
   * restore. Its real selection is now unknown, so keeping the old registry
   * identity would let a later continuation compare against a stale effort.
   * Cancel the active continuation through forget() so the child must be
   * rebuilt; only fall back to rollback if forget could not release it.
   */
  function retireContinuationChild(childId, continuation) {
    if (forgetChild(childId) === true) return true
    rollbackContinuation(continuation)
    return false
  }

  function reserveRaw(parentId, role, prompt, scope, cwd) {
    let task
    try {
      task = registry.reserve({ parentId, role, prompt, scope: [...scope], cwd })
    } catch (error) {
      return { error: failedResult('REGISTRY_RESERVE_FAILED', `task reservation failed: ${errorMessage(error)}`, { role }) }
    }
    if (task === null || typeof task !== 'object' || !isNonEmptyString(task.id) || typeof task.finish !== 'function') {
      return { error: failedResult('REGISTRY_INVALID', 'registry.reserve() must return { id, finish(status) }', { role }) }
    }
    return { task }
  }

  function duplicateTaskResult(role, task, attempts) {
    return {
      status: 'accepted',
      role,
      code: 'TASK_IN_PROGRESS',
      taskId: task.id,
      message: 'an identical task is already active; this call did not start, claim, or release it',
      ...(attempts === undefined || attempts.length === 0 ? {} : { attempts }),
    }
  }

  async function attemptSpawn(input) {
    const {
      parent, parentId, role, taskText, promptText, description, routes,
      subagents, llm, config, signal, effortTaskId,
      getCurrentTask, releaseCurrentTask, finishCurrentTask, reserveNextTask,
    } = input
    const attempts = []
    let lastFailure

    for (let index = 0; index < routes.length; index += 1) {
      const route = routes[index]
      const hasNext = index + 1 < routes.length
      if (signal.aborted) {
        return { status: 'aborted', role, ...abortInfo(signal), ...(attempts.length === 0 ? {} : { attempts }) }
      }

      let resolved
      try {
        resolved = await resolveEffort({
          llm,
          route,
          parent,
          signal,
          task: taskText,
          config,
          taskId: effortTaskId,
          onJudge,
          sessionId: parent.session.id,
        })
      } catch (error) {
        if (signal.aborted) {
          return { status: 'aborted', role, ...abortInfo(signal), ...(attempts.length === 0 ? {} : { attempts }) }
        }
        lastFailure = { code: errorCode(error) ?? 'EFFORT_PREFLIGHT_FAILED', message: errorMessage(error) }
        attempts.push({ provider: route.provider, model: route.model, effort: route.effort, ...lastFailure })
        continue
      }

      const selection = readSelection(resolved?.selection)
      if (selection === undefined) {
        lastFailure = { code: 'INVALID_SELECTION', message: 'resolveEffort returned no usable selection' }
        attempts.push({ provider: route.provider, model: route.model, effort: route.effort, ...lastFailure })
        continue
      }
      if (signal.aborted) {
        return { status: 'aborted', role, ...abortInfo(signal), ...(attempts.length === 0 ? {} : { attempts }) }
      }

      const currentTask = getCurrentTask()
      if (currentTask === undefined) {
        return failedResult('REGISTRY_TASK_LOST', 'the active task reservation disappeared before claim', { role })
      }
      const childId = randomUUID()
      const childName = childNameFor(role, childId)
      try {
        registry.claim(childId, { parentId, role, selection, taskId: currentTask.id, name: childName })
      } catch (error) {
        forgetChild(childId)
        return failedResult('REGISTRY_CLAIM_FAILED', `child registration failed: ${errorMessage(error)}`, {
          role,
          ...(attempts.length === 0 ? {} : { attempts }),
        })
      }

      const observation = createChildObservation(ctx, childId)
      if (observation.error !== undefined) {
        forgetChild(childId)
        releaseCurrentTask()
        return failedResult(
          'EVENT_OBSERVATION_UNAVAILABLE',
          `child lifecycle observation could not be installed: ${errorMessage(observation.error)}`,
          { role, ...(attempts.length === 0 ? {} : { attempts }) },
        )
      }
      try {
      let activation
      try {
        activation = await subagents.startActivation({
          childId,
          name: childName,
          provider: SPAWN_PROVIDER,
          parent,
          prompt: [{ type: 'text', text: promptText }],
          label: labelFor(role, description),
          agentOptions: selection,
          delivery: 'caller',
          maxDepth: 1,
          signal,
        })
      } catch (error) {
        // startActivation only rejects before a child is established.
        const forgotten = forgetChild(childId)
        if (forgotten === false) {
          finishCurrentTask('failed')
          releaseCurrentTask()
          if (signal.aborted) {
            return { status: 'aborted', role, ...abortInfo(signal), ...(attempts.length === 0 ? {} : { attempts }) }
          }
          return failedResult(
            'REGISTRY_FORGET_FAILED',
            'the unstarted child claim could not be released; the fallback cannot be claimed',
            { role, ...(attempts.length === 0 ? {} : { attempts }) },
          )
        }
        releaseCurrentTask()
        const failure = { code: errorCode(error) ?? 'ACTIVATION_START_FAILED', message: errorMessage(error) }
        attempts.push({
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
          ...failure,
        })
        lastFailure = failure
        if (signal.aborted) {
          return { status: 'aborted', role, ...abortInfo(signal), ...(attempts.length === 0 ? {} : { attempts }) }
        }
        if (!hasNext) break
        const next = reserveNextTask()
        if (next.error !== undefined) return { ...next.error, attempts }
        if (next.duplicate !== undefined) return duplicateTaskResult(role, next.duplicate, attempts)
        continue
      }

      const handle = inspectActivationHandle(activation)
      if (!handle.valid) {
        // Dispose and silence any result promise on the rejected handle; it
        // must not surface as an unhandled rejection after this dispatch fails.
        await discardActivation(activation)
        // No child was established: never leave a continuable identity or an
        // active task lock behind for an invalid activation handle.
        if (forgetChild(childId) === false) finishCurrentTask('failed')
        releaseCurrentTask()
        return failedResult('INVALID_ACTIVATION', 'host startActivation returned an invalid activation handle', {
          role,
          ...(attempts.length === 0 ? {} : { attempts }),
        })
      }
      const actualChildId = handle.childId
      if (actualChildId !== childId) {
        await stopActivation(activation)
        if (forgetChild(childId) === false) finishCurrentTask('failed')
        releaseCurrentTask()
        return failedResult(
          'CHILD_ID_MISMATCH',
          `host established child ${JSON.stringify(actualChildId)} instead of the reserved id ${JSON.stringify(childId)}`,
          { role, childId: actualChildId, ...(attempts.length === 0 ? {} : { attempts }) },
        )
      }

      const settled = await awaitActivation(activation, signal)
      if (settled.aborted) {
        if (settled.result === undefined && settled.resultError !== undefined && settled.disposeError !== undefined) {
          return failedResult(
            'CANCEL_CONFIRMATION_FAILED',
            `cancellation could not be confirmed: ${errorMessage(settled.disposeError)}`,
            { role, childId },
          )
        }
        // Cancellation dominates: once the caller's signal aborted, a late
        // completion must not be resurrected into a completed result.
        return { status: 'aborted', role, childId, ...abortInfo(signal) }
      }

      if (settled.resultError !== undefined) {
        await stopActivation(activation)
        if (signal.aborted) {
          return { status: 'aborted', role, childId, ...abortInfo(signal), ...(attempts.length === 0 ? {} : { attempts }) }
        }
        const failure = {
          code: errorCode(settled.resultError) ?? 'ACTIVATION_RESULT_REJECTED',
          message: errorMessage(settled.resultError),
        }
        attempts.push({
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
          childId,
          ...failure,
        })
        lastFailure = failure
        if (hasNext && !READ_ONLY_ROLES.has(role)) {
          const safety = writeRetrySafety(observation, parentId, undefined)
          if (!safety.ok) {
            return failedResult(safety.code, safety.reason, {
              role,
              childId,
              ...(attempts.length === 0 ? {} : { attempts }),
            })
          }
        }
        finishCurrentTask('failed')
        releaseCurrentTask()
        if (!hasNext) break
        const next = reserveNextTask()
        if (next.error !== undefined) return { ...next.error, attempts }
        if (next.duplicate !== undefined) return duplicateTaskResult(role, next.duplicate, attempts)
        continue
      }

      const result = settled.result
      const stopReason = result !== null && typeof result === 'object' && typeof result.stopReason === 'string'
        ? result.stopReason
        : undefined
      if (stopReason === 'completed') {
        const evidence = verifyChildTerminalEvidence(observation, parentId, 'completed', { parentLabel: 'dispatch' })
        if (!evidence.ok) {
          return failedResult(
            'COMPLETION_UNVERIFIED',
            `activation reported completed, but the real subagent/start+end evidence could not be confirmed: ${evidence.reason}`,
            {
              role,
              childId,
              ...(attempts.length === 0 ? {} : { attempts }),
            },
          )
        }
        return {
          status: 'completed',
          role,
          childId,
          text: outputText(result.output),
          stopReason: 'completed',
          selection,
        }
      }
      if (stopReason === 'aborted') {
        return { status: 'aborted', role, childId }
      }
      if (stopReason === 'error') {
        if (signal.aborted) {
          return { status: 'aborted', role, childId, ...abortInfo(signal), ...(attempts.length === 0 ? {} : { attempts }) }
        }
        const failure = { code: 'CHILD_ERROR', message: 'child ended with stopReason error', stopReason: 'error' }
        attempts.push({
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
          childId,
          ...failure,
        })
        lastFailure = failure
        if (hasNext && !READ_ONLY_ROLES.has(role)) {
          const safety = writeRetrySafety(observation, parentId, 'error')
          if (!safety.ok) {
            return failedResult(safety.code, safety.reason, {
              role,
              childId,
              stopReason: 'error',
              ...(attempts.length === 0 ? {} : { attempts }),
            })
          }
        }
        finishCurrentTask('failed')
        releaseCurrentTask()
        if (!hasNext) break
        const next = reserveNextTask()
        if (next.error !== undefined) return { ...next.error, attempts }
        if (next.duplicate !== undefined) return duplicateTaskResult(role, next.duplicate, attempts)
        continue
      }
      return failedResult(
        'CHILD_NOT_COMPLETED',
        `child ended with stopReason ${JSON.stringify(stopReason ?? 'missing')}; no further route was tried`,
        {
          role,
          childId,
          ...(stopReason === undefined ? {} : { stopReason }),
          ...(attempts.length === 0 ? {} : { attempts }),
        },
      )
      } finally {
        observation.dispose()
      }
    }

    return failedResult(
      lastFailure?.code ?? 'ROLE_ROUTE_UNAVAILABLE',
      lastFailure?.message ?? 'no model route could be prepared',
      {
        role,
        ...(lastFailure?.stopReason === undefined ? {} : { stopReason: lastFailure.stopReason }),
        attempts,
      },
    )
  }

  async function runSpawnStage(parent, input) {
    const { role, taskText, description, scope, signal } = input
    const parentId = parent.session.id
    const cwd = parent.session?.header?.cwd ?? process.cwd()

    let config
    try {
      config = effectiveConfigFor(store, parentId)
    } catch (error) {
      return failedResult('CONFIG_UNAVAILABLE', `configuration could not be read: ${errorMessage(error)}`, { role })
    }
    let routes
    try {
      routes = roleRoutes(config, role, parent.model.current())
    } catch (error) {
      return failedResult(errorCode(error) ?? 'ROLE_ROUTE_UNAVAILABLE', errorMessage(error), { role })
    }
    if (!Array.isArray(routes) || routes.length === 0) {
      return failedResult('ROLE_ROUTE_UNAVAILABLE', `no model route is configured for role ${JSON.stringify(role)}`, { role })
    }
    routes = routes.slice(0, MAX_ATTEMPTS)

    const customPrompt = roleCustomPrompt(config, role)
    let promptText
    try {
      promptText = rolePrompt(role, taskText, customPrompt)
    } catch (error) {
      return failedResult(errorCode(error) ?? 'INVALID_ARGUMENT', errorMessage(error), { role })
    }

    const services = servicesFor(false)
    if (services.error) return { ...services.error, role }

    const ownedTaskIds = new Set()
    let currentTask
    let taskFinished = false

    function acquireTask() {
      const reserved = reserveRaw(parentId, role, taskText, scope, cwd)
      if (reserved.error !== undefined) return { error: reserved.error }
      const task = reserved.task
      if (activeTaskIds.has(task.id)) return { duplicate: task }
      activeTaskIds.add(task.id)
      ownedTaskIds.add(task.id)
      currentTask = task
      taskFinished = false
      return { task }
    }
    function releaseCurrentTask() {
      if (currentTask === undefined) return
      ownedTaskIds.delete(currentTask.id)
      activeTaskIds.delete(currentTask.id)
      currentTask = undefined
      taskFinished = false
    }
    function finishCurrentTask(status) {
      if (currentTask === undefined || taskFinished) return
      taskFinished = true
      finishTask(currentTask, status)
    }

    const first = acquireTask()
    if (first.duplicate !== undefined) return duplicateTaskResult(role, first.duplicate)
    if (first.error !== undefined) return first.error
    const effortTaskId = currentTask.id

    try {
      let result
      try {
        result = await attemptSpawn({
          parent,
          parentId,
          role,
          taskText,
          promptText,
          description,
          routes,
          subagents: services.subagents,
          llm: services.llm,
          config,
          signal,
          effortTaskId,
          getCurrentTask: () => currentTask,
          releaseCurrentTask,
          finishCurrentTask,
          reserveNextTask: () => acquireTask(),
        })
      } catch (error) {
        result = failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error), { role })
      }
      finishCurrentTask(result.status)
      return result
    } finally {
      for (const taskId of ownedTaskIds) activeTaskIds.delete(taskId)
    }
  }

  async function runPipeline(parent, stages, args, scope, signal) {
    const results = []
    let previousText = ''
    for (const stage of stages) {
      if (signal.aborted) {
        return { status: 'aborted', ...abortInfo(signal), stages: results }
      }
      const stageResult = await runSpawnStage(parent, {
        role: stage.role,
        taskText: stageTaskText(previousText, stage.prompt),
        description: args.description,
        scope,
        signal,
      })
      results.push(stageResult)
      if (stageResult.status !== 'completed') {
        return { ...stageResult, stages: results }
      }
      previousText = typeof stageResult.text === 'string' ? stageResult.text : ''
    }
    const last = results[results.length - 1]
    return {
      status: 'completed',
      role: last.role,
      childId: last.childId,
      text: last.text,
      stopReason: 'completed',
      ...(last.selection === undefined ? {} : { selection: last.selection }),
      stages: results,
    }
  }

  async function attemptContinue(input) {
    const { parent, parentId, role, prompt, childId, knownSelection, scope, routes, subagents, llm, config, customPrompt, signal, effortTaskId } = input
    if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }

    let selection
    let lastFailure
    for (const route of routes) {
      if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }
      try {
        const resolved = await resolveEffort({
          llm,
          route,
          parent,
          signal,
          task: prompt,
          config,
          taskId: effortTaskId,
          onJudge,
          sessionId: parent.session.id,
        })
        const candidate = readSelection(resolved?.selection)
        if (candidate === undefined) {
          lastFailure = { code: 'INVALID_SELECTION', message: 'resolveEffort returned no usable selection' }
          continue
        }
        selection = candidate
        break
      } catch (error) {
        if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }
        lastFailure = { code: errorCode(error) ?? 'EFFORT_PREFLIGHT_FAILED', message: errorMessage(error) }
      }
    }
    if (selection === undefined) {
      return failedResult(
        'CHILD_ROUTE_CHANGED',
        `the current role route cannot be resolved (${lastFailure?.code ?? 'UNKNOWN'}: ${lastFailure?.message ?? 'no usable route'}); start a new full task instead of continuing this child`,
        { role, childId },
      )
    }
    const routeChanged = knownSelection !== undefined
      && (knownSelection.provider !== selection.provider || knownSelection.model !== selection.model)
    if (routeChanged) {
      return failedResult(
        'CHILD_ROUTE_CHANGED',
        'the role route provider or model changed since this child was created; changing the provider, model, or permissions cannot be applied to an existing child; start a new full task instead of continuing this child',
        { role, childId },
      )
    }
    // Only the reasoning effort may move on an existing child. The host
    // records it for future steps without adding a message or starting a run.
    const effortChanged = knownSelection !== undefined
      && knownSelection.reasoningEffort !== selection.reasoningEffort
    if (effortChanged
      && (subagents === null || typeof subagents !== 'object'
        || typeof subagents.selectModel !== 'function')) {
      return failedResult(
        'CHILD_EFFORT_CHANGE_UNAVAILABLE',
        'the role effort changed since this child was created, but ctx.subagents.selectModel() is unavailable so its effort cannot be changed safely; start a new full task instead',
        { role, childId },
      )
    }
    if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }

    let continuation
    try {
      continuation = registry.resume(childId, {
        parentId,
        role,
        prompt,
        scope,
        selection,
      })
    } catch (error) {
      if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }
      return failedResult(errorCode(error) ?? 'CHILD_CONTINUATION_REFUSED', errorMessage(error), { role, childId })
    }
    if (!isContinuationTask(continuation)) {
      rollbackContinuation(continuation)
      return failedResult(
        'REGISTRY_INVALID',
        'registry.resume() must return { id, finish(status), rollback() }',
        { role, childId },
      )
    }
    if (signal.aborted) {
      rollbackContinuation(continuation)
      return { status: 'aborted', role, childId, ...abortInfo(signal) }
    }

    // Register first, then move the child to the new effort. A failed or
    // cancelled selection releases the registration and restores the child's
    // previous choice, so an accepted increment never runs at a silent default.
    let hostSelectionChanged = false
    if (effortChanged) {
      try {
        await subagents.selectModel(
          childId,
          selection,
          { kind: 'ancestor', agent: parent },
          signal,
        )
        hostSelectionChanged = true
      } catch (error) {
        const cause = errorCode(error)
        const unconfirmed = cause === 'PERSISTENCE_UNCONFIRMED'
        if (unconfirmed) retireContinuationChild(childId, continuation)
        else rollbackContinuation(continuation)
        if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }
        return failedResult(
          'CHILD_EFFORT_CHANGE_FAILED',
          `child ${JSON.stringify(childId)} could not change its effort to ${JSON.stringify(selection.reasoningEffort ?? 'adapter default')} under this parent${cause === undefined ? '' : ` (${cause})`}; no increment was sent${unconfirmed ? '; the child may already have recorded the new effort, so its continuation identity was discarded' : ''}; start a new full task instead: ${errorMessage(error)}`,
          {
            role,
            childId,
            ...(cause === undefined ? {} : { causeCode: cause }),
            ...(unconfirmed ? { selectionUnconfirmed: true } : {}),
          },
        )
      }
      if (signal.aborted) {
        const restored = await restoreHostSelection(subagents, parent, childId, knownSelection)
        if (restored) rollbackContinuation(continuation)
        else retireContinuationChild(childId, continuation)
        return {
          status: 'aborted',
          role,
          childId,
          ...abortInfo(signal),
          ...(restored ? {} : { effortRollbackFailed: true }),
        }
      }
    }

    // The accepted receipt only queues the increment. Watch for the resumed
    // run's real start/end pair so the execution lock cannot outlive it.
    const observation = createContinuationObservation(ctx, childId, parentId, stopReason => {
      pendingContinuations.delete(observation)
      finishTask(continuation, continuationTaskStatus(stopReason))
    })
    if (observation.error !== undefined) {
      let selectionRestored = true
      if (hostSelectionChanged) {
        selectionRestored = await restoreHostSelection(subagents, parent, childId, knownSelection)
      }
      if (selectionRestored) rollbackContinuation(continuation)
      else retireContinuationChild(childId, continuation)
      return failedResult(
        'EVENT_OBSERVATION_UNAVAILABLE',
        `continuation lifecycle observation could not be installed: ${errorMessage(observation.error)}${selectionRestored ? '' : '; the changed effort could not be restored on the child, so its continuation identity was discarded. Start a new full task instead'}`,
        { role, childId, ...(selectionRestored ? {} : { effortRollbackFailed: true }) },
      )
    }
    pendingContinuations.add(observation)

    let messageId
    try {
      messageId = await subagents.sendMessage(parent, childId, [{
        type: 'text',
        text: continuationTaskText(prompt, customPrompt),
      }], { signal })
    } catch (error) {
      observation.dispose()
      pendingContinuations.delete(observation)
      const selectionRestored = hostSelectionChanged
        ? await restoreHostSelection(subagents, parent, childId, knownSelection)
        : true
      if (selectionRestored) rollbackContinuation(continuation)
      else retireContinuationChild(childId, continuation)
      if (signal.aborted) {
        return {
          status: 'aborted',
          role,
          childId,
          ...abortInfo(signal),
          ...(selectionRestored ? {} : { effortRollbackFailed: true }),
        }
      }
      const cause = errorCode(error)
      return failedResult(
        'CHILD_CONTINUATION_UNAVAILABLE',
        `child ${JSON.stringify(childId)} can no longer be continued under this parent${cause === undefined ? '' : ` (${cause})`}; start a new full task with a new child instead: ${errorMessage(error)}${selectionRestored ? '' : ' The changed effort could not be restored on the child; its continuation identity was discarded.'}`,
        {
          role,
          childId,
          ...(cause === undefined ? {} : { causeCode: cause }),
          ...(selectionRestored ? {} : { effortRollbackFailed: true }),
        },
      )
    }
    return {
      status: 'accepted',
      role,
      childId,
      ...(isNonEmptyString(messageId) ? { messageId } : {}),
      selection,
    }
  }

  async function continueChild(parent, input) {
    const { role, prompt, childId, scope, signal } = input
    const parentId = parent.session.id

    let known
    try {
      known = registry.lookup(childId)
    } catch (error) {
      return failedResult('CHILD_LOOKUP_FAILED', `child lookup failed: ${errorMessage(error)}`, { role, childId })
    }
    if (known === null || known === undefined || typeof known !== 'object') {
      return failedResult('CHILD_NOT_FOUND', `child ${JSON.stringify(childId)} is not registered; start a new full task instead`, { role, childId })
    }
    if (known.parentId !== parentId) {
      return failedResult('CHILD_PARENT_MISMATCH', 'child belongs to another parent session; cross-parent continuation is refused; start a new full task instead', { role, childId })
    }
    if (known.role !== role) {
      return failedResult('CHILD_ROLE_MISMATCH', `child is registered to role ${JSON.stringify(known.role)}, not ${JSON.stringify(role)}; start a new full task instead`, { role, childId })
    }
    let knownSelection
    if (known.selection !== undefined) {
      knownSelection = readSelection(known.selection)
      if (knownSelection === undefined) {
        return failedResult('CHILD_ROUTE_UNVERIFIABLE', 'the child route record is unusable; start a new full task instead', { role, childId })
      }
    }

    const services = servicesFor(true)
    if (services.error) return { ...services.error, role, childId }
    if (signal.aborted) return { status: 'aborted', role, childId, ...abortInfo(signal) }

    let config
    try {
      config = effectiveConfigFor(store, parentId)
    } catch (error) {
      return failedResult('CONFIG_UNAVAILABLE', `configuration could not be read: ${errorMessage(error)}`, { role, childId })
    }
    let routes
    try {
      routes = roleRoutes(config, role, parent.model.current())
    } catch (error) {
      return failedResult(
        errorCode(error) ?? 'ROLE_ROUTE_UNAVAILABLE',
        `${errorMessage(error)}; start a new full task instead`,
        { role, childId },
      )
    }
    if (!Array.isArray(routes) || routes.length === 0) {
      return failedResult('ROLE_ROUTE_UNAVAILABLE', `no model route is configured for role ${JSON.stringify(role)}; start a new full task instead`, { role, childId })
    }
    routes = routes.slice(0, MAX_ATTEMPTS)
    const customPrompt = roleCustomPrompt(config, role)

    // A continuation adds no child; `registry.resume()` registers a fresh
    // execution task for the same identity after the direct parent/role checks
    // above. A fresh stage id keeps effort resolution independent of it.
    let result
    try {
      result = await attemptContinue({
        parent,
        parentId,
        role,
        prompt,
        childId,
        knownSelection,
        scope,
        routes,
        subagents: services.subagents,
        llm: services.llm,
        config,
        customPrompt,
        signal,
        effortTaskId: randomUUID(),
      })
    } catch (error) {
      result = failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error), { role, childId })
    }
    return result
  }

  async function executeInner(parent, args, signal) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return failedResult('INVALID_ARGUMENT', 'args must be an object')
    }
    if (parent === null || typeof parent !== 'object'
      || parent.session === null || typeof parent.session !== 'object'
      || !isNonEmptyString(parent.session.id)
      || parent.model === null || typeof parent.model !== 'object'
      || typeof parent.model.current !== 'function') {
      return failedResult('INVALID_PARENT', 'execute requires the live parent Agent with session.id and model.current()')
    }
    if (args.inheritContext === true) {
      return failedResult('INHERIT_CONTEXT_UNSUPPORTED', 'inheritContext is not supported: pass a complete self-contained task; no conversation history is copied')
    }
    if (args.description !== undefined && typeof args.description !== 'string') {
      return failedResult('INVALID_ARGUMENT', 'description must be a string when supplied')
    }
    let scope
    if (args.scope === undefined) scope = []
    else if (!Array.isArray(args.scope) || args.scope.some(item => typeof item !== 'string')) {
      return failedResult('INVALID_ARGUMENT', 'scope must be an array of strings when supplied')
    } else scope = [...args.scope]
    if (args.childId !== undefined && !isNonEmptyString(args.childId)) {
      return failedResult('INVALID_ARGUMENT', 'childId must be a non-empty string when supplied')
    }

    if (args.pipeline !== undefined) {
      if (!Array.isArray(args.pipeline) || args.pipeline.length === 0) {
        return failedResult('INVALID_ARGUMENT', 'pipeline must be a non-empty array of {role, prompt} stages')
      }
      const stages = []
      for (let index = 0; index < args.pipeline.length; index += 1) {
        const stage = args.pipeline[index]
        if (stage === null || typeof stage !== 'object' || Array.isArray(stage)
          || !isNonEmptyString(stage.role) || !isNonEmptyString(stage.prompt)) {
          return failedResult('INVALID_ARGUMENT', `pipeline stage ${index + 1} must be { role, prompt } with non-empty strings`)
        }
        stages.push({ role: stage.role, prompt: stage.prompt })
      }
      if (args.childId !== undefined) {
        return failedResult('INVALID_ARGUMENT', 'childId continuation cannot be combined with pipeline')
      }
      // Validate every stage prompt/role before the first child starts.
      for (let index = 0; index < stages.length; index += 1) {
        try {
          rolePrompt(stages[index].role, stages[index].prompt)
        } catch (error) {
          return failedResult(errorCode(error) ?? 'INVALID_ARGUMENT', `pipeline stage ${index + 1}: ${errorMessage(error)}`)
        }
      }
      if (signal.aborted) return { status: 'aborted', ...abortInfo(signal) }
      return runPipeline(parent, stages, args, scope, signal)
    }

    if (!isNonEmptyString(args.role)) {
      return failedResult('INVALID_ARGUMENT', 'role must be a non-empty string')
    }
    if (!isNonEmptyString(args.prompt)) {
      return failedResult('INVALID_ARGUMENT', args.childId === undefined
        ? 'prompt must be a non-empty complete task'
        : 'prompt must be a non-empty increment for the existing child')
    }

    if (args.childId !== undefined) {
      if (signal.aborted) return { status: 'aborted', role: args.role, childId: args.childId, ...abortInfo(signal) }
      return continueChild(parent, { role: args.role, prompt: args.prompt, childId: args.childId, scope, signal })
    }
    if (signal.aborted) return { status: 'aborted', role: args.role, ...abortInfo(signal) }
    return runSpawnStage(parent, {
      role: args.role,
      taskText: args.prompt,
      description: args.description,
      scope,
      signal,
    })
  }

  function execute(parent, args, signal) {
    if (disposed) {
      return Promise.resolve(failedResult('DISPATCHER_DISPOSED', 'dispatcher has been disposed'))
    }
    let linked
    try {
      linked = linkSignal(signal)
    } catch (error) {
      return Promise.resolve(failedResult('INVALID_ARGUMENT', errorMessage(error)))
    }
    const entry = { controller: linked.controller, done: undefined }
    const done = (async () => {
      try {
        return await executeInner(parent, args, linked.controller.signal)
      } catch (error) {
        return failedResult(errorCode(error) ?? 'DISPATCH_FAILED', errorMessage(error))
      } finally {
        try {
          linked.detach()
        } catch {
          // Detach failures never belong to the dispatch result.
        }
      }
    })()
    entry.done = done
    active.add(entry)
    void done.then(() => {
      active.delete(entry)
    })
    return done
  }

  function dispose() {
    if (shutdown !== undefined) return shutdown
    disposed = true
    for (const observation of pendingContinuations) observation.dispose()
    pendingContinuations.clear()
    const pending = [...active]
    for (const entry of pending) {
      try {
        entry.controller.abort(dispatchError('DISPATCHER_DISPOSED', 'dispatcher was disposed'))
      } catch {
        // An aborted controller cannot reject this loop.
      }
    }
    shutdown = Promise.allSettled(pending.map(entry => entry.done)).then(() => undefined)
    return shutdown
  }

  return { execute, dispose }
}
