#!/usr/bin/env node
// Manual rc.4 browser check. Pipe ONE private loopback login URL on stdin;
// never pass it in argv. No stored browser profile, traces, screenshots or logs.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

export const origin = 'http://127.0.0.1:4080'
const endpoint = '/api/dsh-auto-slim/session'
export const hero = '[data-conversation-variant="main"][data-content-phase="hero"][data-conversation-session]:visible'
const trigger = `${hero} [data-composer-card] button[aria-haspopup="menu"]:has([data-model-id])`
const menu = '[data-model-menu] .das.menu'
const toggle = `${menu} button[role="switch"]`
const detail = `${menu} button[data-model-menu-pane="auto-slim-effort"]`
const picker = `${menu} select`
export const newSession = 'button:is([aria-label="新建会话"],[aria-label="New session"]):visible'
const policy = ['dynamic', 'default', 'follow']
const report = { ok: false, stage: 'input', gets: 0, posts: 0, usage: 0, restored: false }

export function check(value) {
  if (!value) throw new Error()
}

export function loginURL() {
  check(!process.stdin.isTTY && process.argv.length === 2)
  const line = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
  check(line.startsWith(`${origin}/?`) && !/[\s\\]/.test(line))
  const url = new URL(line)
  check(url.origin === origin && url.pathname === '/' && !url.username && !url.password && !url.hash)
  check(url.searchParams.getAll('token').length === 1 && url.searchParams.get('token'))
  return url.href
}

function loadChromium() {
  // Prevent Playwright debug output from echoing navigation arguments.
  delete process.env.DEBUG
  delete process.env.PWDEBUG
  const require = createRequire(import.meta.url)
  const candidates = [process.env.PLAYWRIGHT_CORE_PATH, 'playwright-core', 'playwright',
    'F:/nodejs/node_modules/zcode-app-cli/node_modules/playwright-core']
  for (const name of candidates.filter(Boolean)) {
    try { return require(name).chromium } catch { /* try the next local install */ }
  }
  throw new Error()
}

export async function launchProbe() {
  const executablePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(path => path && existsSync(path))
  const browser = await loadChromium().launch({ headless: true, executablePath,
    args: ['--disable-background-networking', '--disable-sync', '--disable-component-update', '--no-first-run'] })
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US', viewport: { width: 1440, height: 960 } })
    context.setDefaultTimeout(12000)
    const page = await context.newPage()
    return { browser, page }
  } catch (error) {
    await browser.close().catch(() => {})
    throw error
  }
}

export async function openBlankSession(page, report) {
  report.stage = 'new-session'
  await page.locator(newSession).last().click()
  report.stage = 'blank-session'
  const blank = page.locator(hero)
  const id = () => blank.getAttribute('data-conversation-session')
  // New Session may first show a workspace-less home. Use the workspace's
  // own New Session action, not a session tree row or the workspace picker.
  const unbound = page.locator('[data-conversation-variant="main"][data-content-phase="hero"]:not([data-conversation-session]):visible')
  await blank.or(unbound).waitFor()
  if (await unbound.isVisible()) {
    report.stage = 'workspace-new-session'
    const selector = 'button:is([aria-label^="New session in " i],[aria-label$="中新建会话"])'
    const workspace = page.locator(`[data-row-key^="workspace:"]:has(${selector}):visible`).first()
    await workspace.hover()
    report.stage = 'workspace-click'
    if (await unbound.isVisible()) await workspace.locator(selector).click()
    report.workspaceNew = true
  }
  report.stage = 'session-id'
  await blank.waitFor()
  const session = await id()
  check(session)
  return { blank, id, session }
}

async function diagnostics(page) {
  for (const [key, selector] of Object.entries({ loginPrompt: 'input[type=password]:visible', newButtons: newSession,
    heroPhase: '[data-content-phase="hero"]', sessionNodes: '[data-conversation-session]', mainNodes: '[data-conversation-variant="main"]',
    workspaceButtons: '[data-row-key^="workspace:"] button[aria-keyshortcuts]', modelButtons: '[data-composer-card] button:has([data-model-id])',
    heroes: hero, composers: '[data-composer-card]:visible', triggers: trigger, menus: '[data-model-menu]:visible',
    switches: toggle, entries: detail, pickers: picker, alerts: `${menu} [role=alert]` })) {
    report[key] = await page.locator(selector).count()
  }
}

async function probe(page, url) {
  const context = page.context()
  let session, allowedPatch
  const isTarget = u => u.origin === origin && u.pathname === endpoint && !!session &&
    u.searchParams.getAll('sessionId').length === 1 && u.searchParams.get('sessionId') === session

  // Pass through the real host. Refuse unrelated destinations and any write
  // other than the one session field the current UI action should submit.
  await context.routeWebSocket(u => u.origin !== 'ws://127.0.0.1:4080', socket => socket.close())
  await context.route('**/*', route => {
    const req = route.request()
    const u = new URL(req.url())
    if (u.origin !== origin) return route.abort()
    if (u.pathname === '/api/dsh-auto-slim/usage') {
      report.usage++
      return route.abort()
    }
    if (u.pathname === endpoint) {
      if (!isTarget(u)) return route.abort()
      if (req.method() === 'POST') {
        if (!allowedPatch || req.postData() !== allowedPatch) return route.abort()
        allowedPatch = undefined
      } else if (req.method() !== 'GET') return route.abort()
    }
    return route.continue()
  })
  report.stage = 'login'
  const navigation = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 })
  check(navigation?.ok())
  const opened = await openBlankSession(page, report)
  const { blank, id } = opened
  session = opened.session
  report.stage = 'model-trigger'
  await page.locator(trigger).waitFor()
  // rc.4 can reuse the automatic startup blank for New Session. Never open
  // a sidebar history row, and stop on any transition away from the hero.
  async function verifyBlank() {
    check(session === await id())
    report.tokenTab = await page.getByRole('tab', { name: /^(?:Token 用量|Tokens)$/i }).count() > 0
    check(!report.tokenTab && report.usage === 0)
  }
  await verifyBlank()
  report.blank = true

  const button = page.locator(trigger)
  const options = page.locator(`${picker}:enabled`)
  let changed = false
  async function exchange(action, patch) {
    check(await id() === session)
    const method = patch ? 'POST' : 'GET'
    if (patch) {
      allowedPatch = JSON.stringify(patch)
      changed = true
    }
    try {
      const [response] = await Promise.all([
        page.waitForResponse(r => isTarget(new URL(r.url())) && r.request().method() === method),
        action(),
      ])
      check(response.ok() && !response.fromServiceWorker())
      const { enabled, mainEffort } = await response.json()
      check(typeof enabled === 'boolean' && typeof mainEffort === 'string' && mainEffort)
      if (patch) {
        check(response.request().postData() === JSON.stringify(patch))
        check(patch.enabled === undefined || enabled === patch.enabled)
        check(patch.mainEffort === undefined || mainEffort === patch.mainEffort)
        report.posts++
      } else report.gets++
      return { enabled, mainEffort }
    } finally {
      allowedPatch = undefined
    }
  }
  const waitSwitch = enabled => page.locator(`${toggle}:enabled[aria-checked="${enabled}"]`).waitFor()
  async function open() {
    if (await button.getAttribute('aria-expanded') === 'true') {
      await button.click()
      await page.locator('[data-model-menu]').waitFor({ state: 'hidden' })
    }
    const state = await exchange(() => button.click())
    await waitSwitch(state.enabled)
    return state
  }
  async function switchTo(enabled) {
    const state = await exchange(() => page.locator(toggle).click(), { enabled })
    await waitSwitch(enabled)
    if (enabled) check(state.mainEffort === 'dynamic')
    return state
  }
  async function pane(expected) {
    await page.locator(detail).click()
    await options.waitFor()
    check(await options.inputValue() === expected)
  }
  async function choose(mainEffort) {
    const state = await exchange(() => options.selectOption({ value: mainEffort }), { mainEffort })
    check(state.enabled)
    await page.waitForFunction(({ picker, mainEffort }) => {
      const select = document.querySelector(picker)
      return select && !select.disabled && select.value === mainEffort
    }, { picker, mainEffort })
  }
  report.stage = 'initial-get'
  const original = await open()
  // An explicit enable always resets the effort. Don't risk losing a saved
  // adapter level if the original selector is hidden or no longer supports it.
  if (!policy.includes(original.mainEffort)) {
    report.stage = 'restore-preflight'
    check(original.enabled)
    await pane(original.mainEffort)
    check(await options.locator('option:checked:enabled').count() === 1)
    const again = await open()
    check(again.enabled && again.mainEffort === original.mainEffort)
  }
  try {
    report.stage = 'toggle'
    if (original.enabled) await switchTo(false)
    await switchTo(true)
    report.stage = 'dynamic-pane'
    await pane('dynamic')
    report.auto = true
    const manual = await options.locator('option:enabled').evaluateAll((rows, policy) =>
      rows.map(row => row.value).find(value => value && !policy.includes(value)), policy)
    const target = manual || 'default'
    report.stage = 'choose-level'
    await choose(target)
    report.manual = !!manual
    report.stage = 'reopen'
    const saved = await open()
    check(saved.enabled && saved.mainEffort === target)
    await pane(target)
    report.reopened = true
    report.stage = 'reselect-auto'
    await choose('dynamic')
    report.reselected = true
    await verifyBlank()
  } finally {
    if (changed) {
      const previousStage = report.stage
      report.stage = 'restore'
      let current = await open()
      if (!current.enabled && (original.enabled || current.mainEffort !== original.mainEffort)) current = await switchTo(true)
      if (current.mainEffort !== original.mainEffort) {
        await pane(current.mainEffort)
        await choose(original.mainEffort)
        current = await open()
      }
      if (!original.enabled && current.enabled) await switchTo(false)
      const restored = await open()
      check(restored.enabled === original.enabled && restored.mainEffort === original.mainEffort)
      if (original.enabled) await pane(original.mainEffort)
      report.restored = true
      report.stage = previousStage
    }
  }
  report.stage = 'final-blank'
  await verifyBlank()
  check(report.restored)
}

async function main() {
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
}

function invokedDirectly() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (invokedDirectly()) await main()
