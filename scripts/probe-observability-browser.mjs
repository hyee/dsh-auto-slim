#!/usr/bin/env node
// Read-only rc.4 browser check for the auto-slim observation UI.
// Pipe ONE private loopback login URL on stdin; never pass it in argv.
// This visits only a freshly created blank session. It never opens a history
// row, sends a prompt, writes auto-slim state, or saves a profile, trace,
// screenshot or log. The progress dock was intentionally removed, so this
// check asserts it is absent and never polled; data-populated Token usage or
// settings UI and host conversation history need an active session/profile and
// are deliberately not exercised here. One manual read-only progress API GET
// and bundle markers only prove endpoint/bundle facts, not a rendered UI.
import { check, hero, loginURL, launchProbe, openBlankSession, origin } from './probe-menu-browser.mjs'

const progressEndpoint = '/api/dsh-auto-slim/progress'
const usageEndpoint = '/api/dsh-auto-slim/usage'
const apiPrefix = '/api/dsh-auto-slim/'
const dockSlot = '[data-slot="conversation.input.dock"]'
const viewSlot = '[data-slot="conversation.view"]'
const progress = '[data-auto-slim-progress]'
const progressRows = `${progress} [data-role][data-stage]`
const usage = `${viewSlot} [data-auto-slim-usage]`
const coverage = `${viewSlot} [data-auto-slim-coverage]`
const council = `${viewSlot} [data-auto-slim-council]`
const report = {
  ok: false,
  scope: 'blank-new-session',
  stage: 'input',
  synthetic: false,
  blank: false,
  dockSlot: 0,
  dockEntry: 0,
  progressMounted: 0,
  progressRows: 0,
  tokenTab: 0,
  conversationView: 0,
  usageMounted: 0,
  coverageMounted: 0,
  councilMounted: 0,
  progressGets: 0,
  autoProgress: 0,
  manualProgress: 0,
  blockedProgress: 0,
  usageGets: 0,
  blockedOtherApi: 0,
  blockedWrites: 0,
  blockedOrigin: 0,
  apiStatus: 0,
  apiJson: false,
  apiIdentity: false,
  apiEmpty: false,
  bundle: false,
  bundleProgress: false,
  bundleUsage: false,
  bundleSettings: false,
  progressUiObserved: false,
  usageUiObserved: false,
  limits: 'blank hero has no conversation.view or Token page and no data-bearing snapshot; the Auto Slim progress dock is removed (no entry, progress nodes, polling or queued/delivered receipt UI), host conversation history is host-rendered and not exercised on a blank session, while bundle markers prove settings/usage code presence and progress-dock absence, not a data-populated UI; the progress endpoint is checked only by one manual read-only GET',
}

async function diagnostics(page) {
  report.loginPrompt = await page.locator('input[type=password]:visible').count()
  report.heroes = await page.locator(hero).count()
  report.sessionNodes = await page.locator('[data-conversation-session]').count()
  report.dockSlots = await page.locator(dockSlot).count()
  report.dockEntries = await page.locator(`${dockSlot} [data-plugin*="dsh-auto-slim"]`).count()
  report.viewSlots = await page.locator(viewSlot).count()
  report.progressNodes = await page.locator('[data-auto-slim-progress]').count()
}

async function probe(page, url) {
  const context = page.context()
  let target
  let manual = false

  // The page may talk only to the target loopback host. With the dock removed
  // the client must not poll: the only allowed auto-slim read is the explicit
  // probe GET below for the fresh blank session, after its id is known.
  await context.routeWebSocket(u => {
    if (u.origin === 'ws://127.0.0.1:4080') return false
    report.blockedOrigin++
    return true
  }, socket => socket.close())
  await context.route('**/*', route => {
    const request = route.request()
    const u = new URL(request.url())
    if (u.origin !== origin) {
      report.blockedOrigin++
      return route.abort()
    }
    if (!u.pathname.startsWith(apiPrefix)) return route.continue()
    if (request.method() !== 'GET' && request.method() !== 'HEAD') report.blockedWrites++
    if (u.pathname === usageEndpoint) {
      report.usageGets++
      return route.abort()
    }
    if (u.pathname === progressEndpoint) {
      const keys = [...u.searchParams.keys()]
      const ids = u.searchParams.getAll('sessionId')
      const allowed = request.method() === 'GET' && target !== undefined
        && ids.length === 1 && ids[0] === target
        && keys.every(key => key === 'sessionId')
      if (!allowed) {
        report.blockedProgress++
        return route.abort()
      }
      report.progressGets++
      if (manual) report.manualProgress++
      else report.autoProgress++
      return route.continue()
    }
    report.blockedOtherApi++
    return route.abort()
  })

  report.stage = 'login'
  const navigation = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 })
  check(navigation?.ok())
  const opened = await openBlankSession(page, report)
  const { id, session } = opened
  target = session
  report.stage = 'blank-ui'
  await page.waitForTimeout(300)
  report.blank = true

  report.dockSlot = await page.locator(`${hero} ${dockSlot}`).count()
  report.dockEntry = await page.locator(`${dockSlot} [data-plugin*="dsh-auto-slim"]`).count()
  report.progressMounted = await page.locator(progress).count()
  report.progressRows = await page.locator(progressRows).count()
  report.tokenTab = await page.getByRole('tab', { name: /^(?:Token 用量|Tokens)$/i }).count()
  report.conversationView = await page.locator(viewSlot).count()
  report.usageMounted = await page.locator(usage).count()
  report.coverageMounted = await page.locator(coverage).count()
  report.councilMounted = await page.locator(council).count()

  // The UI never polls progress after the dock removal, so issue the one real
  // read-only request here with the page's own authenticated fetch.
  report.stage = 'real-api'
  manual = true
  let api
  try {
    api = await page.evaluate(async ({ path, sessionId }) => {
      try {
        const response = await fetch(path, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          headers: { accept: 'application/json' },
        })
        const type = response.headers.get('content-type') || ''
        let body
        try { body = await response.json() } catch { body = undefined }
        return {
          status: response.status,
          json: /^application\/json\b/i.test(type),
          identity: body !== null && typeof body === 'object' && body.sessionId === sessionId,
          empty: body !== null && typeof body === 'object'
            && Array.isArray(body.items) && body.items.length === 0,
        }
      } catch {
        return { status: 0, json: false, identity: false, empty: false }
      }
    }, { path: `${progressEndpoint}?${new URLSearchParams({ sessionId: session })}`, sessionId: session })
  } finally {
    manual = false
  }
  report.apiStatus = api.status
  report.apiJson = api.json
  report.apiIdentity = api.identity
  report.apiEmpty = api.empty
  check(report.apiStatus === 200 && report.apiJson && report.apiIdentity && report.apiEmpty)

  // A blank hero cannot mount the data UI. Confirm the browser received the
  // current bundle: settings/usage markers are present and the removed progress
  // dock marker is gone, without claiming anything rendered.
  report.stage = 'bundle'
  const bundle = await page.evaluate(async () => {
    const inspect = async (url) => {
      try {
        const absolute = new URL(url, location.href)
        if (absolute.origin !== location.origin) return null
        const response = await fetch(absolute.href, { credentials: 'same-origin', cache: 'no-store' })
        if (!response.ok) return null
        const text = await response.text()
        return {
          progress: text.includes('data-auto-slim-progress'),
          usage: text.includes('data-auto-slim-usage'),
          settings: text.includes('data-auto-slim-model-check') && text.includes('data-auto-slim-help'),
        }
      } catch {
        return null
      }
    }
    const boot = globalThis.__DSH_BOOT__
    const entry = boot !== null && typeof boot === 'object' && Array.isArray(boot.entries)
      ? boot.entries.find(item => item !== null && typeof item === 'object' && item.id === 'dsh-auto-slim')
      : undefined
    if (entry && typeof entry.url === 'string') {
      const hit = await inspect(entry.url)
      if (hit) return { located: true, ...hit }
    }
    for (const script of document.scripts) {
      if (typeof script.src !== 'string' || !script.src.includes('/plugins/')
        || !script.src.includes('dsh-auto-slim')) continue
      const hit = await inspect(script.src)
      if (hit) return { located: true, ...hit }
    }
    return { located: false, progress: false, usage: false, settings: false }
  })
  report.bundle = bundle.located
  report.bundleProgress = bundle.progress
  report.bundleUsage = bundle.usage
  report.bundleSettings = bundle.settings

  report.stage = 'final-blank'
  check(await id() === session)
  report.stage = 'checks'
  check(report.blank)
  // The host may omit an empty composer slot entirely; either way no Auto Slim
  // entry or progress node may be mounted.
  check(report.dockEntry === 0)
  check(report.progressMounted === 0)
  check(report.progressRows === 0)
  check(report.tokenTab === 0)
  check(report.conversationView === 0)
  check(report.usageMounted === 0)
  check(report.coverageMounted === 0)
  check(report.councilMounted === 0)
  check(report.usageGets === 0)
  check(report.blockedProgress === 0)
  check(report.blockedWrites === 0)
  check(report.autoProgress === 0)
  check(report.manualProgress === 1)
  check(report.progressGets === 1)
  check(report.bundle && !report.bundleProgress && report.bundleUsage && report.bundleSettings)
  check(report.apiStatus === 200 && report.apiJson && report.apiIdentity && report.apiEmpty)
}

let browser, page
try {
  const url = loginURL()
  report.stage = 'browser'
  const launched = await launchProbe()
  browser = launched.browser
  page = launched.page
  await probe(page, url)
  report.stage = 'complete'
  report.ok = true
} catch {
  if (page) await diagnostics(page).catch(() => {})
  process.exitCode = 1
} finally {
  if (browser) await browser.close().catch(() => {})
  console.log(JSON.stringify(report))
}
