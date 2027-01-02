#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { readHost } from './smoke-host.mjs'

const SELF = fileURLToPath(import.meta.url)
const PLUGIN = createRequire(import.meta.url)('../package.json')
const PROFILE = 'reload-probe'
const ROUTE = { provider: PROFILE, model: 'offline' }
const ORCHESTRATOR = 'slim_auto_orchestrator'
const STATUS = 'slim_auto_task_status'
const ACTIVE = 2
const DISPOSED = 4

async function bounded(promise, label) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`reload probe timed out: ${label}`)), 15_000)
    })])
  } finally {
    clearTimeout(timer)
  }
}

async function execute(agent, name, args) {
  const batch = await bounded(agent.ctx.tools.execute({
    agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }],
  }), name)
  const { result } = batch.results[0]
  assert.equal(result.isError, false, `${name}: ${result.error?.message}`)
  return result
}

async function readChild(persistence, parentId, childId) {
  const sessions = await persistence.list()
  assert.deepEqual(sessions.filter(({ header }) => header.parentSession === parentId).map(({ header }) => header.id), [childId])
  const handle = await persistence.open(childId, 'read')
  try {
    assert.equal(handle.header.origin, 'subagent')
    const { events } = await handle.read(handle.inheritedEventCount)
    return {
      turns: events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind),
      relays: events.filter(event => event.type === 'user/message' && event.data.source?.kind === 'agent-message')
        .map(event => event.data),
    }
  } finally {
    await handle.close()
  }
}

async function checkRefusal(parent, receipt, notice) {
  const { taskId, childId, attemptId } = receipt
  const status = await execute(parent, STATUS, { id: taskId, attemptId })
  const byChild = await execute(parent, STATUS, { id: childId })
  const resume = await execute(parent, 'slim_auto_resume', { childId, prompt: 'Continue only the unfinished increment.' })
  const text = notice.content.map(block => block.text).join('\n')
  const fields = ({ code, reason, nextAction }) => ({ code, reason, nextAction })
  const failure = fields(status.value)
  const { code, reason, nextAction } = failure
  assert.equal(status.value.taskId, taskId)
  assert.equal(status.value.attemptId, attemptId)
  assert.equal(status.value.childId, childId)
  assert.equal(status.value.ledger, 'cancelled')
  assert.equal(status.value.availability, 'blocked')
  assert.equal(byChild.value.taskId, taskId)
  assert.equal(byChild.value.availability, 'blocked')
  assert.equal(resume.value.status, 'failed')
  assert.deepEqual(fields(byChild.value), failure, 'task and child status must agree')
  assert.deepEqual(fields(resume.value), failure, 'slim_auto_resume and task status must agree')
  for (const result of [notice, status, byChild, resume]) {
    assert.doesNotMatch(JSON.stringify(result), /expectedAttemptId|attempt-changed|before scheduling any remaining work/i)
  }
  assert.equal(code, 'RECOVERY_SCOPE_UNVERIFIED')
  assert.equal(reason, 'scope-unverified')
  assert.match(nextAction, /\bstop\b/i)
  assert.match(nextAction, /\breport\b/i)
  assert.match(nextAction, /\b(?:do not|never|must not|no)\b[^.!?]*\b(?:spawn|re-?dispatch|replace(?:ment)?)\b/i)
  for (const value of [taskId, childId, attemptId, code, reason, nextAction]) {
    assert.ok(text.includes(value), `missing ${value} in parent notice: ${text}`)
  }
  return { code, reason }
}

async function scenario(ctx, entry, LlmAdapter, role) {
  // A direct host invocation outside a model step has no tool/call log. This
  // suffices for a reader, but leaves the writer's original scope unprovable.
  const writer = role === 'fixer'
  const parentId = `reload-${role}-${randomUUID()}`
  const entered = Promise.withResolvers()
  const notified = Promise.withResolvers()
  const requests = [], starts = [], ends = []
  const offStart = ctx.on('subagent/start', info => starts.push(info))
  const offEnd = ctx.on('subagent/end', info => ends.push(info))
  const unregister = ctx.llm.registerAdapter([ROUTE.provider], new class extends LlmAdapter {
    async listModels(provider) {
      return [await this.resolveModel(provider, ROUTE.model)]
    }
    async *stream({ sessionId, signal }) {
      requests.push(sessionId)
      if (sessionId === parentId) notified.resolve()
      else if (requests.length === 1) {
        entered.resolve(sessionId)
        await once(signal, 'abort')
        signal.throwIfAborted()
      }
      const text = 'ok'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }())
  const handle = await ctx.agents.create({ sessionId: parentId, agentOptions: ROUTE, meta: { cwd: process.cwd() } })
  const parent = handle.agent
  try {
    const prompt = `Report the result of ${randomUUID()} without making changes.`
    const { value: receipt } = await execute(parent, ORCHESTRATOR, {
      role, prompt, waitMode: 'background', ...(writer ? { scope: ['probe.txt'] } : {}),
    })
    assert.equal(receipt.status, 'accepted', JSON.stringify(receipt))
    assert.equal(receipt.background, true)
    const { childId, taskId, attemptId } = receipt
    assert.equal(await bounded(entered.promise, 'initial child stream'), childId)
    const old = entry.fiber
    const oldLedger = entry.moduleNamespace.getTaskLedger(old.ctx)
    assert.equal(oldLedger.mode, 'persistent')
    await bounded(entry.update({ disabled: true }), 'Cordis unload')
    assert.equal(old.state, DISPOSED)
    assert.equal(parent.ctx.tools.get(STATUS, parent), undefined)
    assert.equal(ctx.agents.get(childId), undefined, 'old child must be cold before the next generation loads')
    const before = await readChild(ctx.sessionPersistence, parentId, childId)
    assert.deepEqual(before.turns, ['aborted'])
    assert.deepEqual(requests, [childId], 'old generation woke the parent before handoff')
    assert.equal(before.relays.length, 1)
    assert.equal(before.relays[0].source.senderSessionId, parentId)
    assert.ok(JSON.stringify(before.relays[0].content).includes(prompt))

    await entry.update({ disabled: false })
    await bounded(entry.fiber.await(), 'Cordis reload')
    assert.notEqual(entry.fiber.uid, old.uid)
    assert.equal(entry.options.name, PLUGIN.name)
    assert.equal(entry.fiber.state, ACTIVE)
    assert.equal(ctx.agents.get(parentId), parent)
    const ledger = entry.moduleNamespace.getTaskLedger(entry.fiber.ctx)
    assert.notEqual(ledger, oldLedger)
    await bounded(notified.promise, 'terminal notice waking parent')
    await bounded(parent.whenIdle(), 'parent idle')
    const isNotice = message => message.source?.form === 'notice' && message.source.senderSessionId === childId
    const events = await parent.session.readEvents()
    const queued = events.flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : []).filter(isNotice)
    const notices = events.filter(event => event.type === 'user/message' && isNotice(event.data)).map(event => event.data)
    assert.equal(notices.length, 1)
    const [notice] = notices
    assert.deepEqual(queued.map(message => message.id), [notice.id])
    assert.equal(notice.source.kind, 'subagent-settled')
    assert.equal(notice.source.stopReason, writer ? 'aborted' : 'completed', JSON.stringify(notice.content))
    let refusal
    if (writer) {
      assert.equal(events.some(event => event.type === 'tool/call' && event.data.name === ORCHESTRATOR), false)
      refusal = await checkRefusal(parent, receipt, notice)
      const notifications = await ledger.listNotifications(parentId)
      assert.deepEqual(notifications.map(record => record.messageId), [notice.id])
    }

    const expected = writer ? ['aborted'] : ['aborted', 'completed']
    const ids = expected.map(() => childId)
    assert.deepEqual(requests, [...ids, parentId])
    assert.deepEqual(starts.map(run => run.id), ids)
    assert.ok(starts.every(run => run.parentSessionId === parentId && run.local && run.provider === 'spawn'))
    assert.equal(new Set(starts.map(run => run.runId)).size, expected.length)
    assert.deepEqual(ends.map(run => run.runId), starts.map(run => run.runId))
    assert.deepEqual(ends.map(run => run.stopReason), expected)
    const after = await readChild(ctx.sessionPersistence, parentId, childId)
    assert.deepEqual(after.turns, expected)
    assert.equal(after.relays.length, expected.length)
    assert.equal(after.relays[0].id, before.relays[0].id)
    if (!writer) {
      assert.equal(after.relays[1].source.senderSessionId, parentId)
      assert.notEqual(after.relays[1].id, before.relays[0].id)
      assert.ok(!JSON.stringify(after.relays[1].content).includes(prompt), 'replayed the initial delegation')
    }
    const { task } = await ledger.inspectTask(taskId)
    assert.equal(ledger.mode, 'persistent')
    assert.equal(task.attempts[0].attemptId, attemptId)
    assert.equal(task.attempts[0].recoverableCancellation, true)
    assert.deepEqual(task.attempts.map(attempt => attempt.childId), ids)
    assert.deepEqual(task.attempts.map(attempt => attempt.state), writer ? ['cancelled'] : ['cancelled', 'succeeded'])
    console.log('reload probe:', { role, childId, turns: after.turns, notices: notices.length, ...refusal })
  } finally {
    await handle.dispose()
    unregister()
    offStart()
    offEnd()
  }
}

async function runChild(host) {
  globalThis.fetch = async () => { throw new Error('reload probe: external requests are disabled') }
  const hostRequire = createRequire(join(host, 'package.json'))
  const load = name => import(pathToFileURL(hostRequire.resolve(`@deepseek-ai/${name}`)).href)
  const { runProfile } = await load('dsh/profile-boot')
  const { initProfile } = await load('dsh-app-boot')
  const { createLaunchEnvironmentSnapshot } = await load('dsh-launch-environment')
  const { LlmAdapter, isAgentLoopRequest } = await load('dsh-llm')
  const dir = join(process.env.DSH_HOME, 'profiles', PROFILE)
  initProfile(dir, ['@deepseek-ai/dsh-base', PLUGIN.name])
  mkdirSync(join(dir, 'node_modules'))
  symlinkSync(resolve(dirname(SELF), '..'), join(dir, 'node_modules', PLUGIN.name), process.platform === 'win32' ? 'junction' : 'dir')
  const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }])
  const { ctx, shutdown } = await runProfile({ environment, profile: PROFILE, patchFiles: [], args: [] })
  let code = 1
  try {
    const entry = [...ctx.loader.entries()].find(row => row.options.id === 'auto-slim')
    assert.equal(entry.options.name, PLUGIN.name)
    assert.equal(entry.fiber.state, ACTIVE)
    ctx.on('llm/stream', (request, next) => {
      assert.ok(isAgentLoopRequest(request) && request.provider === ROUTE.provider && request.model === ROUTE.model,
        'reload probe blocked a non-local or auxiliary model request')
      return next()
    }, { global: true, prepend: true })
    await scenario(ctx, entry, LlmAdapter, 'explorer')
    await scenario(ctx, entry, LlmAdapter, 'fixer')
    code = 0
  } catch (error) {
    console.error(error)
  } finally {
    await shutdown.shutdown(code)
  }
}

function runIsolated(host, keep) {
  const { version } = readHost(host)
  const sandbox = mkdtempDisposableSync(join(tmpdir(), 'dsh-slim-reload-'))
  try {
    const home = join(sandbox.path, 'home'), workspace = join(sandbox.path, 'workspace'), temp = join(sandbox.path, 'tmp')
    for (const path of [home, workspace, temp]) mkdirSync(path)
    const env = {
      HOME: home, USERPROFILE: home, TMP: temp, TEMP: temp, TMPDIR: temp,
      DSH_HOME: join(home, 'dsh'), DSH_AGENTS_HOME: join(home, 'agents'), DSH_TELEMETRY_DISABLED: '1',
      DSH_SLIM_RELOAD_CHILD: '1',
    }
    for (const key of ['PATH', 'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'WINDIR', 'LANG']) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    const result = spawnSync(process.execPath, [SELF, '--host', host], {
      env, cwd: workspace, stdio: 'inherit', windowsHide: true, timeout: 60_000,
    })
    if (result.error) throw result.error
    if (result.status === 0) console.log(`reload probe: PASS — DSH ${version}, ${PLUGIN.name}@${PLUGIN.version}`)
    return result.status ?? 1
  } finally {
    if (keep) console.log(`reload probe: kept ${sandbox.path}`)
    else sandbox.remove()
  }
}

const { values } = parseArgs({ options: { host: { type: 'string' }, keep: { type: 'boolean' } } })
const root = (values.host ?? process.env.DSH_HOST_ROOT)?.trim()
if (!root) throw new Error('reload probe requires --host <dsh-install-root> or DSH_HOST_ROOT')
if (process.env.DSH_SLIM_RELOAD_CHILD === '1') await runChild(root)
else process.exitCode = runIsolated(resolve(root), values.keep)
