/**
 * shot/src/capture.mjs —— 真正干活的那一层：**另起一个隐藏的 headless 浏览器，截一张图**。
 *
 * 一次 `captureOne` 的顺序（每一步都在真机上验过，别随手调换）：
 *   选空闲端口 → 建临时 profile → spawn 浏览器 → 等调试口 → 连**浏览器级** CDP
 *   → （可选）`Storage.setCookies` 灌鉴权 cookie → 建独立 browser context
 *   → `Target.createTarget({url})` 开页（**唯一的开页方式**）→ `Target.attachToTarget` flatten
 *   → `Page.enable` / `Runtime.enable` → 等侧栏会话行（实测 ~8.8s）
 *   → **点侧栏里目标会话那一行**（选会话只能靠点，注入 localStorage 不生效）
 *   → 轮询到 `active` 且消息节点 > 0 → 设主题三件套 → 等 settle → 截图 → 写文件。
 *
 * 边界 / 不变量：
 *   - **绝不导航**：不开第二个页面地址、不重载、不用任何导航类 CDP 调用。
 *   - **不干扰使用者**：自己的 `--user-data-dir` 临时目录 + `--headless=new`。
 *   - **不用 `waitForDebuggerOnStart`**：真机实测它会把页面卡在 `phase: hero` 不动。
 *   - **无论成功失败**：杀真正的浏览器进程（pid 来自 CDP）、删临时 profile；删不掉写 `cleanupWarning`。
 *   - 渲染没就绪也照样返回图，但 `ready:false` 且 `reason` 写清卡在哪 —— 不假装成功。
 *
 * 真机耗时（2026-11-25 实测，Edge headless，1410×905）：单张约 **16.5 秒**；
 * 日+夜约 **26.4 秒**（两次独立 `captureOne`，各自 45s 超时，不共享 deadline）。
 */

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Cdp, delay, freePort } from './cdp.mjs'
import { browserArgs, waitForCdp } from './browser.mjs'
import { browserPidOf, cleanupBrowser, killTree } from './cleanup.mjs'
import {
  buildStateExpression,
  loginStateOf,
  normalizeScheme,
  pickSessionScript,
  readinessOf,
  sidebarExpression,
  themeScript,
} from './wait.mjs'

/** 轮询渲染状态的间隔：够密（250ms 内就能看到点击生效），又不至于把 CDP 打满。 */
const POLL_INTERVAL_MS = 250

/** 默认值集中放这里，避免两处不一致。 */
const DEFAULTS = {
  width: 1440,
  height: 900,
  waitMs: 20000,
  settleMs: 1400,
  fullPage: false,
  timeoutMs: 45000,
  sidebarMs: 15000,
}

/**
 * PNG 的宽高在 IHDR 里（第 16..24 字节）；读不出来就返回 null，不编一个数字。
 * `live.mjs`（拍真渲染器）也用它，所以导出。
 */
export function pngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) {
    return { width: null, height: null }
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/** 数字参数收口：非法值一律回落默认，避免把 NaN 传进 CDP。 */
function positive(value, fallback) {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback
}

/** 允许 0 的数字参数（`settleMs: 0` 是合法用法：不等，立刻拍）。 */
function nonNegative(value, fallback) {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback
}

/** 把调用方给的 cookie 规整成 `Storage.setCookies` 要的形状（只补默认值，缺 name/value 的丢掉）。 */
function normalizeCookies(cookies, origin) {
  if (!Array.isArray(cookies) || cookies.length === 0) return []
  let host = '127.0.0.1'
  try {
    host = new URL(origin).hostname || host
  } catch {
    /* origin 不是合法 URL 时就用默认 host */
  }
  const out = []
  for (const raw of cookies) {
    if (!raw || typeof raw !== 'object') continue
    const name = typeof raw.name === 'string' ? raw.name : ''
    const value = typeof raw.value === 'string' ? raw.value : ''
    if (!name || !value) continue
    out.push({
      name,
      value,
      domain: typeof raw.domain === 'string' && raw.domain ? raw.domain : host,
      path: typeof raw.path === 'string' && raw.path ? raw.path : '/',
      httpOnly: raw.httpOnly !== false,
      secure: raw.secure === true,
      sameSite: typeof raw.sameSite === 'string' && raw.sameSite ? raw.sameSite : 'Strict',
    })
  }
  return out
}

/** 在页面里求值一个表达式并拿回 `value`（失败返回 undefined，不抛）。 */
async function evaluate(cdp, pageSessionId, expression, { awaitPromise = false } = {}) {
  try {
    const response = await cdp.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise },
      pageSessionId,
    )
    return response?.result?.value
  } catch {
    return undefined
  }
}

/** 读一次渲染状态；读不到（页面还在加载 / 还在导航）返回 null，不抛。 */
async function readState(cdp, pageSessionId, sessionId) {
  const raw = await evaluate(cdp, pageSessionId, buildStateExpression(sessionId))
  if (typeof raw !== 'string' || !raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * 等侧栏出现会话行（实测约 8.8 秒）；顺带每 ~1 秒判一次登录态，
 * 401 / 白屏时不必把 sidebarMs 等满，早收工并说清"是没登录态"。
 *
 * @returns {Promise<{ rows: number, state: object | null, login: { loggedIn: boolean, reason: string } }>}
 */
async function waitForSidebar(cdp, pageSessionId, deadline, sessionId) {
  const startedAt = Date.now()
  let rows = 0
  let state = null
  let login = { loggedIn: false, reason: '还没读到页面状态（页面可能仍在加载）' }
  let lastLoginCheck = 0
  while (Date.now() < deadline) {
    const value = await evaluate(cdp, pageSessionId, sidebarExpression())
    if (typeof value === 'number' && value > 0) return { rows: value, state, login: { loggedIn: true, reason: '' } }
    if (Date.now() - lastLoginCheck > 1000) {
      lastLoginCheck = Date.now()
      state = (await readState(cdp, pageSessionId, sessionId)) || state
      login = loginStateOf(state)
      // 给页面 2.5 秒把界面画出来；过了还没起来就按"没登录态"提前结束。
      if (!login.loggedIn && Date.now() - startedAt > 2500) return { rows, state, login }
    }
    await delay(POLL_INTERVAL_MS)
  }
  return { rows, state, login }
}

/**
 * 截一张图。
 *
 * @param {{
 *   browser: { path: string, name?: string },
 *   origin: string,            // GUI 地址（可带 ?token=）；本函数不会再拼 token
 *   sessionId: string,
 *   scheme?: 'light' | 'dark',
 *   width?: number, height?: number,
 *   waitMs?: number, settleMs?: number, fullPage?: boolean,
 *   outFile: string, timeoutMs?: number, sidebarMs?: number,
 *   cookies?: Array<{ name: string, value: string, domain?: string, path?: string,
 *                     httpOnly?: boolean, secure?: boolean, sameSite?: string }>,
 * }} options
 * @returns {Promise<{ ok: boolean, file: string | null, bytes: number | null,
 *   width: number | null, height: number | null, state: object | null, ready: boolean,
 *   elapsedMs: number, error: string | null, reason: string | null,
 *   cleanupWarning: string | null }>}
 *   `reason` = "图出来了但这张不算就绪"（`ready:false` 时非空），与 `error`（整次失败）分开；
 *   `cleanupWarning` 只在临时 profile 没删掉时非空（正常时是 null）。
 */
export async function captureOne(options) {
  const startedAt = Date.now()
  const input = options && typeof options === 'object' ? options : {}
  const scheme = normalizeScheme(input.scheme)
  const width = Math.round(positive(input.width, DEFAULTS.width))
  const height = Math.round(positive(input.height, DEFAULTS.height))
  const waitMs = positive(input.waitMs, DEFAULTS.waitMs)
  const settleMs = nonNegative(input.settleMs, DEFAULTS.settleMs)
  const sidebarMs = positive(input.sidebarMs, DEFAULTS.sidebarMs)
  const fullPage = input.fullPage === true
  const timeoutMs = positive(input.timeoutMs, DEFAULTS.timeoutMs)
  const outFile = typeof input.outFile === 'string' ? input.outFile : ''
  const origin = typeof input.origin === 'string' ? input.origin : ''
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
  const browser = input.browser
  const cookies = normalizeCookies(input.cookies, origin)

  const result = {
    ok: false,
    file: null,
    bytes: null,
    width: null,
    height: null,
    state: null,
    ready: false,
    elapsedMs: 0,
    error: null,
    reason: null,
    cleanupWarning: null,
  }

  let child = null
  let profileDir = null
  let cdp = null
  let watchdog = null
  let timedOut = false
  let browserContextId = null
  let browserPid = null

  try {
    if (!origin) throw new Error('captureOne 需要 origin（GUI 地址，可带 ?token=）')
    if (!sessionId) throw new Error('captureOne 需要 sessionId')
    if (!outFile) throw new Error('captureOne 需要 outFile')
    if (!browser || typeof browser.path !== 'string' || !browser.path) {
      throw new Error(browser?.reason || '没有可用的浏览器（findBrowser 没给出路径）')
    }
    if (typeof WebSocket !== 'function') throw new Error('这个 Node 没有全局 WebSocket（需要 Node 22+）')

    const deadline = startedAt + timeoutMs
    const left = (cap) => Math.max(500, Math.min(cap, deadline - Date.now()))

    const port = await freePort()
    profileDir = mkdtempSync(path.join(tmpdir(), 'dsh-shot-'))
    child = spawn(browser.path, browserArgs({ port, profileDir, width, height }), {
      stdio: 'ignore',
      windowsHide: true,
    })
    const spawnFailure = new Promise((_, reject) => {
      child.once('error', (error) => reject(new Error(`浏览器进程起不来（${browser.path}）：${error.message}`)))
    })
    // 万一调试口先应答、后面才来 error，这个 Promise 就没人 await 了：
    // 挂一个空 catch，免得变成未处理拒绝（Node 会为此打警告）。
    spawnFailure.catch(() => {})
    // 总超时兜底：到点就砍进程，卡住的 CDP 调用会因为连接关闭而失败，不会拖死调用方。
    watchdog = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, Math.max(1000, timeoutMs))

    const version = await Promise.race([
      waitForCdp(port, { timeoutMs: left(15000), intervalMs: 150 }),
      spawnFailure,
    ])
    if (!version?.webSocketDebuggerUrl) throw new Error(`调试口 ${port} 没给出 webSocketDebuggerUrl`)

    // 浏览器级连接：cookie 与 target 的创建都在这一层做。
    cdp = await Cdp.connect(version.webSocketDebuggerUrl, { timeoutMs: left(15000), requestTimeoutMs: 25000 })
    // 真正的浏览器 pid（spawn 出来的只是启动器，它先退出；收尾要靠这个 pid 杀树）。
    browserPid = await browserPidOf(cdp)

    const created = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })
    browserContextId = created?.browserContextId || null

    // 鉴权 cookie 必须灌进**我们要用的那个 context**：不传 browserContextId 会落到默认 context，
    // 而页面开在新建的 context 里 —— 那样 cookie 一条都带不上（401）。
    if (cookies.length > 0) {
      await cdp.send('Storage.setCookies', browserContextId ? { cookies, browserContextId } : { cookies })
    }

    // 唯一的开页方式（本文件里没有任何"导航"调用）。
    const target = await cdp.send(
      'Target.createTarget',
      browserContextId ? { url: origin, browserContextId } : { url: origin },
    )
    const targetId = String(target?.targetId || '')
    if (!targetId) throw new Error('Target.createTarget 没返回 targetId')

    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    const pageSessionId = String(attached?.sessionId || '')
    if (!pageSessionId) throw new Error(`attachToTarget 没给出会话 id（target ${targetId}）`)

    await cdp.send('Page.enable', {}, pageSessionId)
    await cdp.send('Runtime.enable', {}, pageSessionId)
    await cdp.trySend(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false },
      pageSessionId,
    )
    // 只影响 prefers-color-scheme；换令牌要靠后面的主题三件套，这里顺手设一下减少首帧跳色。
    await cdp.trySend(
      'Emulation.setEmulatedMedia',
      { features: [{ name: 'prefers-color-scheme', value: scheme }] },
      pageSessionId,
    )

    // 1) 等侧栏出会话行（`cookies` 为空时也照常走：带 token 的 origin 会让浏览器自己 303 换 cookie）
    const sidebarDeadline = Math.min(deadline, Date.now() + sidebarMs)
    const sidebar = await waitForSidebar(cdp, pageSessionId, sidebarDeadline, sessionId)
    const sidebarRows = sidebar.rows
    const canPick = sidebarRows > 0 || sidebar.login.loggedIn

    // 2) 点目标会话那一行（必要时先展开折叠的工作区）
    let picked = null
    if (canPick) {
      const pickedRaw = await evaluate(cdp, pageSessionId, pickSessionScript(sessionId), { awaitPromise: true })
      if (typeof pickedRaw === 'string' && pickedRaw) {
        try {
          picked = JSON.parse(pickedRaw)
        } catch {
          picked = null
        }
      }
    }

    // 3) 轮询到 active 且消息节点 > 0
    const waitDeadline = Math.min(deadline, Date.now() + waitMs)
    const pollStartedAt = Date.now()
    let state = null
    let login = { loggedIn: false, reason: '还没读到页面状态（页面可能仍在加载）' }
    let verdict = { ready: false, reason: '还没读到页面状态（页面可能仍在加载）' }
    for (;;) {
      state = (await readState(cdp, pageSessionId, sessionId)) || state
      login = loginStateOf(state)
      verdict = readinessOf(state, sessionId)
      if (verdict.ready) break
      // 界面根本没起来（401 / 白屏）：再等下去只是白等，早点收工并说清是哪一类问题。
      if (!login.loggedIn && sidebarRows <= 0 && Date.now() - pollStartedAt > 3000) break
      if (Date.now() >= waitDeadline) {
        if (picked && picked.ok !== true && picked.reason) {
          verdict = { ready: false, reason: `${verdict.reason}；${picked.reason}` }
        }
        break
      }
      await delay(POLL_INTERVAL_MS)
    }

    // 4) 主题三件套（加载后执行；新 profile 默认 dark，light 必须靠这一步）
    await evaluate(cdp, pageSessionId, themeScript(scheme))
    await delay(settleMs)
    const themedState = await readState(cdp, pageSessionId, sessionId)
    if (themedState) state = themedState

    // 5) 拍
    const shot = await cdp.send(
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: fullPage, fromSurface: true },
      pageSessionId,
    )
    const buffer = Buffer.from(String(shot?.data || ''), 'base64')
    if (buffer.length === 0) throw new Error('captureScreenshot 返回了空图（没有 data）')

    mkdirSync(path.dirname(outFile), { recursive: true })
    writeFileSync(outFile, buffer)
    const size = pngSize(buffer)

    result.ok = true
    result.file = outFile
    result.bytes = buffer.length
    result.width = size.width
    result.height = size.height
    result.state = state
    result.ready = verdict.ready === true
    result.error = null
    if (verdict.ready) {
      result.reason = null
    } else if (!login.loggedIn) {
      // 与"会话没等到"分开：这一类是登录态/界面根本没起来，先查 cookie 与 token。
      result.reason = cookies.length > 0
        ? `${login.reason}；已经灌过 ${cookies.length} 条 dsh-auth cookie，仍没起来`
        : `${login.reason}；没有给 cookie（靠带 token 的 URL 自己换，没换成）`
    } else {
      result.reason = String(verdict.reason || '') || null
      // 登录态是好的、只是侧栏没出会话行：把这条线索留在 reason 里，方便排查"图是空白页"。
      if (sidebarRows <= 0) {
        result.reason = `${result.reason ? `${result.reason}；` : ''}侧栏一直没出现会话行（等 ${sidebarMs}ms）`
      }
    }
  } catch (error) {
    result.ok = false
    result.file = null
    result.ready = false
    result.error = timedOut
      ? `截图超时（${timeoutMs}ms）：浏览器已强制结束`
      : String(error?.message || error)
  } finally {
    if (watchdog) clearTimeout(watchdog)
    try {
      if (cdp && browserContextId) await cdp.trySend('Target.disposeBrowserContext', { browserContextId })
      if (cdp) cdp.close()
    } catch {
      /* 连接已经断了 */
    }
    // 收尾交给 cleanup.mjs：杀真正的浏览器（pid 来自 CDP）→ 杀启动器 → 等退出 → 删临时 profile。
    const cleanup = await cleanupBrowser({ child, browserPid, profileDir })
    if (cleanup.cleanupWarning) {
      result.cleanupWarning = cleanup.cleanupWarning
      if (result.reason) result.reason = `${result.reason}；${cleanup.cleanupWarning}`
    }
    result.elapsedMs = Date.now() - startedAt
  }

  return result
}

/** 文件名里的时间戳：可排序、无冒号（Windows 不允许）。 */
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/**
 * 按白天/夜间各截一张（**依次**调 `captureOne`，每次独立进程、独立 45s 超时，不共享 deadline）。
 *
 * @param {{ browser: object, origin: string, sessionId: string,
 *   schemes?: Array<'light' | 'dark'>, width?: number, height?: number,
 *   outDir: string, prefix?: string, fullPage?: boolean, waitMs?: number,
 *   settleMs?: number, timeoutMs?: number, sidebarMs?: number, cookies?: object[] }} options
 * @returns {Promise<{ ok: boolean, shots: object[], failures: Array<{ scheme: string, error: string }> }>}
 */
export async function captureSession(options) {
  const input = options && typeof options === 'object' ? options : {}
  const schemes = Array.isArray(input.schemes) && input.schemes.length > 0 ? input.schemes : ['light', 'dark']
  const outDir = typeof input.outDir === 'string' && input.outDir ? input.outDir : tmpdir()
  const prefix = typeof input.prefix === 'string' && input.prefix ? input.prefix : 'shot'
  const shots = []
  const failures = []

  for (const scheme of schemes) {
    const normalized = normalizeScheme(scheme)
    const file = path.join(outDir, `${prefix}-${normalized}-${stamp()}.png`)
    const one = await captureOne({
      browser: input.browser,
      origin: input.origin,
      sessionId: input.sessionId,
      scheme: normalized,
      width: input.width,
      height: input.height,
      waitMs: input.waitMs,
      settleMs: input.settleMs,
      sidebarMs: input.sidebarMs,
      fullPage: input.fullPage,
      timeoutMs: input.timeoutMs,
      cookies: input.cookies,
      outFile: file,
    })
    if (one.ok) shots.push(one)
    else failures.push({ scheme: normalized, error: String(one.error || '未知错误') })
  }

  return { ok: failures.length === 0, shots, failures }
}
