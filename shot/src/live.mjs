/**
 * shot/src/live.mjs —— 拍**使用者此刻正在看的那个会话**（真渲染器），零干扰、100% 保真。
 *
 * 它和 capture.mjs 是两条完全不同的路，别混：
 *   capture.mjs  另起一个隐藏 headless 浏览器、自己的临时 profile → 拍出来的是"复刻版"；
 *   live.mjs     连 **DSH 自己的调试口** → 拍出来的是使用者屏幕上那一份渲染结果（不重载、不切会话）。
 *
 * 一次 `captureLive` 的顺序：
 *   读 `<DSH_HOME>/webview/cdp-port.txt`（纯数字）→ `GET /json/version` 验活（3 秒）
 *   → `GET /json/list`，**只认 `type=page` 且 `url` 以 `dsh-app://` 开头**那一个
 *     （同端口还有 `type=webview` 的网站页签，挑错就拍到别人的页面）
 *   → 连它的 `webSocketDebuggerUrl` → `Page.enable` + `Runtime.enable`
 *   → 读 `[data-conversation-content]` 的 `data-conversation-session` / `data-content-phase` **核对会话**
 *   → 按 `liveThemePlan()` 逐张拍（**当前主题优先**：那一张一个主题脚本都不发）
 *   → （切换过就）把三件套原样写回 → 复核 → 写盘 → 断连接
 *
 * 不变量（违反即返工）：
 *   - **不做任何导航 / 重载 / 切会话的 CDP 调用**，也不改 localStorage：这是"零干扰"的实质；
 *   - `theme: 'current'` 时**不执行任何改主题的脚本**，只拍现在这个样子；
 *   - 只有 `dark` / `light` / `both` 才动主题，且**拍完必须把原主题原样写回**并复核；
 *   - 会话对不上就**失败并说清**（"当前显示的是 X，不是 Y"），绝不偷偷切过去；
 *   - 只连 DSH 自己的页面，连错 target 一律不拍；
 *   - 不起进程、不留常驻：拍完只 `close()` 这条 WebSocket。
 *
 * 并发不在这里管：**改界面这件事的互斥在宿主侧**（`src/ui-lock.mjs` 的 `uiLock`），
 * 本文件假设"轮到我时只有我在改主题"。
 *
 * `cdpFactory` 可注入（单测用假客户端，不起真浏览器、不出网）；`fs` / `getJson` 同样可注入。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Cdp, getJson } from './cdp.mjs'
import { pngSize } from './capture.mjs'
import {
  conversationExpression,
  generatingExpression,
  liveThemePlan,
  normalizeScheme,
  restoreThemeScript,
  schemeOfTheme,
  themeScript,
} from './wait.mjs'

/** 端口文件相对 `<DSH_HOME>` 的位置（与 webview 插件、start-dsh-debug.cmd 一致）。 */
export const LIVE_PORT_FILE = path.join('webview', 'cdp-port.txt')

/** 只认这个 scheme 的页面：DSH 自己的 Web GUI。 */
export const APP_URL_PREFIX = 'dsh-app://'

/** `theme` 的合法取值；**默认 `both`**（日夜各一张，够一次看全）。 */
export const LIVE_THEMES = Object.freeze(['current', 'dark', 'light', 'both'])

/** 验活 / 取 target 列表的超时：本机 loopback，3 秒已经非常宽。 */
const PROBE_TIMEOUT_MS = 3000

/** 切主题后给渲染一点时间（只切属性，不需要 capture.mjs 那样等 1.4 秒）。 */
const THEME_SETTLE_MS = 250

/** `waitForIdle: true` 时最多等会话安静下来多久，以及轮询间隔。 */
const IDLE_WAIT_MS = 30000
const IDLE_POLL_MS = 400

/**
 * 拿不到调试口时给调用方（以及人）的下一步。
 * 调试口是**启动参数**决定的：运行期补不出来，只能重启一次。
 */
const NEXT_STEP = '下一步：以 --remote-debugging-port 重新启动 DSH 一次'
  + '（由启动流程写入端口文件）'

/** 「拍的时候会话还在生成」那句话的**固定措辞**（测试按原文钉，别改）。 */
export const GENERATING_NOTE = '拍的时候会话仍在生成，图里是中间态'

/** 一行人话（本文件不 import lib/，`src/` 保持自成一体）。 */
function messageOf(error) {
  return String(error?.message ?? error ?? '未知错误')
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 文件名里的时间戳：可排序、无冒号（Windows 不允许）。 */
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/** 字符串参数：trim 后为空就当没给。 */
function textOf(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** `theme` 归一：不认得的（含 undefined）走 `both`。 */
export function normalizeLiveTheme(theme, fallback = 'both') {
  return LIVE_THEMES.includes(theme) ? theme : fallback
}

/**
 * 默认文件名前缀：`live-<会话后缀>`（会话 id 只留安全字符，避免路径分隔符混进来）。
 * 读不到会话 id 时退回 `live` —— 图照样拍，但摘要里会说"没核对上是哪个会话"。
 */
export function livePrefix(sessionId) {
  const safe = String(sessionId ?? '').replace(/[^a-zA-Z0-9_-]/g, '')
  return safe ? `live-${safe.slice(0, 16)}` : 'live'
}

/**
 * 读端口文件。三类失败**分别说**（文件没有 / 内容不是端口 / 端口连不上），
 * 因为处置完全不同；`problem` 非空时调用方直接失败并带上 `NEXT_STEP`。
 *
 * @param {string} dshHome
 * @param {{ readFile: Function }} fs
 * @returns {Promise<{ port: number | null, file: string, problem: string | null }>}
 */
async function readPortFile(dshHome, fs) {
  const file = path.join(dshHome, LIVE_PORT_FILE)
  let raw
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (error) {
    const code = error?.code ?? ''
    return {
      port: null,
      file,
      problem: code === 'ENOENT'
        ? `没有端口文件（${file}）：这次启动没带调试口`
        : `端口文件读不出来（${file}）：${messageOf(error)}`,
    }
  }
  const text = String(raw).replace(/^\uFEFF/, '').trim()
  const port = Number(text)
  if (!/^\d+$/.test(text) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      port: null,
      file,
      problem: `端口文件内容不是端口（${file}）：${JSON.stringify(text.slice(0, 40))}`,
    }
  }
  return { port, file, problem: null }
}

/**
 * 从 `/json/list` 里挑 DSH 自己的页面。
 *
 * **只认** `type === 'page'` 且 `url` 以 `dsh-app://` 开头 —— 同端口那个 `type: 'webview'`
 * 的网站页签是使用者的 OA/浏览器页面，挑错就拍到别人的东西。
 *
 * @param {any[]} targets `/json/list` 的原始返回
 * @returns {{ target: any | null, reason: string | null, skipped: number, appCount: number }}
 *   `skipped` = 被排除掉的 target 数（给摘要"排除了几个"用）。
 */
export function pickDshTarget(targets) {
  const list = Array.isArray(targets) ? targets : []
  const pageTargets = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    if (item.type !== 'page') continue
    pageTargets.push(item)
  }
  const appTargets = pageTargets.filter(
    (item) => typeof item.url === 'string' && item.url.startsWith(APP_URL_PREFIX),
  )
  const skipped = list.length - appTargets.length
  if (appTargets.length === 0) {
    const sample = pageTargets
      .map((item) => String(item.url ?? '').slice(0, 60))
      .slice(0, 3)
      .join('、')
    return {
      target: null,
      skipped,
      appCount: 0,
      reason: `调试口上没有 DSH 自己的页面（要 type=page 且 url 以 ${APP_URL_PREFIX} 开头）；`
        + `现有 page target：${sample || '一个都没有'}`,
    }
  }
  // 多窗口时取第一个（当前桌面端只有一个主窗口）；找到几个由 `appCount` 带出去排障。
  const usable = appTargets.find(
    (item) => typeof item.webSocketDebuggerUrl === 'string' && item.webSocketDebuggerUrl,
  )
  if (!usable) {
    return {
      target: null,
      skipped,
      appCount: appTargets.length,
      reason: `${APP_URL_PREFIX} 页面没给 webSocketDebuggerUrl（连不上它的 CDP）`,
    }
  }
  return { target: usable, skipped, appCount: appTargets.length, reason: null }
}

/** 主题三件套读数 → 可直接比较/写进结果的对象（缺项写空串，不写 undefined）。 */
function themeTriple(theme) {
  return {
    src: String(theme?.src ?? ''),
    colorScheme: String(theme?.colorScheme ?? ''),
    dark: theme?.dark === true,
  }
}

/** 求值一个返回 JSON 字符串的表达式；页面报错、返回怪东西一律 null（不抛）。 */
async function readJson(cdp, expression) {
  try {
    const response = await cdp.send('Runtime.evaluate', { expression, returnByValue: true })
    const raw = response?.result?.value
    if (typeof raw !== 'string' || !raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * 跑一个返回布尔的脚本。`strict: true`（默认）时只有拿到 `true` 才算成功 ——
 * 切主题/还原主题必须严格：拿不到 `true` 就当失败，不能假装改了。
 * `strict: false`（只读的状态判断）拿不到就当 false，不抛。
 */
async function runBoolean(cdp, expression, { strict = true } = {}) {
  try {
    const response = await cdp.send('Runtime.evaluate', { expression, returnByValue: true })
    return response?.result?.value === true
  } catch (error) {
    if (strict) throw error
    return false
  }
}

/** 默认 CDP 客户端：真连 DSH 那个页面的 webSocketDebuggerUrl。 */
function defaultCdpFactory(wsUrl) {
  return Cdp.connect(wsUrl, { timeoutMs: 10000, requestTimeoutMs: 20000 })
}

/**
 * 拍"使用者此刻正在看的那个会话"。
 *
 * @param {{
 *   cdpPort?: number | string,       // 显式端口（不给就读 dshHome 下的端口文件）
 *   dshHome?: string,
 *   sessionId?: string | null,       // 给了就核对；**与当前显示的不一致直接失败**（绝不偷偷切）
 *   fullPage?: boolean,
 *   theme?: 'current' | 'dark' | 'light' | 'both',
 *   waitForIdle?: boolean,           // 只在显式要求时，等"停止生成"消失（最多 30 秒）
 *   outDir?: string,
 *   prefix?: string,
 *   cdpFactory?: (wsUrl: string) => Promise<any>,   // 注入点：单测用假实现
 *   fs?: { readFile: Function, writeFile: Function, mkdir: Function },
 *   getJson?: (url: string, timeoutMs?: number) => Promise<any>,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   shots: Array<{ scheme: string | null, file: string | null, bytes: number | null,
 *     width: number | null, height: number | null, sessionId: string | null, themeChanged: boolean }>,
 *   failures: Array<{ scheme: string | null, error: string }>,
 *   summaryFacts: object,
 * }>}
 */
export async function captureLive(options = {}) {
  const input = options && typeof options === 'object' ? options : {}
  const startedAt = Date.now()
  const theme = normalizeLiveTheme(input.theme)
  const fullPage = input.fullPage === true
  const waitForIdle = input.waitForIdle === true
  const dshHome = textOf(input.dshHome)
  const fs = input.fs ?? { readFile, writeFile, mkdir }
  const httpJson = typeof input.getJson === 'function' ? input.getJson : getJson
  const makeCdp = typeof input.cdpFactory === 'function' ? input.cdpFactory : defaultCdpFactory

  const shots = []
  const failures = []
  const facts = {
    port: null,
    portFile: null,
    portProblem: null,
    browser: null,
    nextStep: null,
    targetUrl: null,
    targetId: null,
    appTargets: 0,
    skippedTargets: 0,
    sessionId: null,
    displayedSessionId: null,
    phase: null,
    sessionUnknown: false,
    generating: false,
    waitForIdle,
    idleWaitMs: 0,
    theme,
    currentScheme: null,
    themeSwitches: 0,
    themePath: [],
    themeChanged: false,
    themeRestored: null,
    themeBefore: null,
    themeAfter: null,
    restoreError: null,
    outDir: null,
    prefix: null,
    fullPage,
    elapsedMs: 0,
    reason: null,
  }

  let cdp = null

  /** 收口：失败也要把已经知道的事实原样带出去（排障不用再猜）。 */
  function result(reason = null) {
    if (reason) facts.reason = reason
    facts.elapsedMs = Math.max(0, Date.now() - startedAt)
    return {
      ok: failures.length === 0 && shots.length > 0,
      shots,
      failures,
      summaryFacts: facts,
    }
  }

  /** 调试口层面的失败：一律带上"下一步"，因为这类只能靠重启补上调试口。 */
  function portFailure(problem) {
    facts.portProblem = problem
    facts.nextStep = NEXT_STEP
    return result(problem)
  }

  try {
    // 0) 输出位置（先定好，失败时也能告诉人该去哪个目录看）
    const outDir = textOf(input.outDir) ?? path.join(dshHome ?? tmpdir(), 'shots')
    facts.outDir = outDir

    // 1) 找 DSH 自己的调试口：显式端口 > 端口文件；拿到后再验活
    let port = Number(input.cdpPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) port = null
    if (port != null) {
      facts.port = port
    } else {
      if (!dshHome) {
        return portFailure('既没有显式 cdpPort，也没有 dshHome —— 找不到 DSH 自己的调试口文件')
      }
      const read = await readPortFile(dshHome, fs)
      facts.portFile = read.file
      if (read.port == null) return portFailure(read.problem)
      port = read.port
      facts.port = port
    }

    try {
      const version = await httpJson(`http://127.0.0.1:${port}/json/version`, PROBE_TIMEOUT_MS)
      facts.browser = String(version?.Browser ?? '') || null
    } catch (error) {
      return portFailure(`端口 ${port} 连不上（DSH 可能不是带调试口启动的）：${messageOf(error)}`)
    }

    // 2) 只在 `type=page` 且 `dsh-app://` 里挑（同端口的 webview=网站页签，拍错就是别人的页面）
    let targets
    try {
      targets = await httpJson(`http://127.0.0.1:${port}/json/list`, PROBE_TIMEOUT_MS)
    } catch (error) {
      return portFailure(`端口 ${port} 拿不到 /json/list：${messageOf(error)}`)
    }
    const picked = pickDshTarget(targets)
    facts.skippedTargets = picked.skipped
    facts.appTargets = picked.appCount
    if (!picked.target) return result(picked.reason)
    facts.targetUrl = String(picked.target.url ?? '') || null
    facts.targetId = picked.target.id == null ? null : String(picked.target.id)

    // 3) 连那个页面（页面级 WebSocket：不需要 flat 会话 id）
    try {
      cdp = await makeCdp(picked.target.webSocketDebuggerUrl)
    } catch (error) {
      return result(`连不上 DSH 页面的 CDP（${facts.targetUrl}）：${messageOf(error)}`)
    }
    if (!cdp || typeof cdp.send !== 'function') return result('CDP 客户端不可用（cdpFactory 没返回 send）')
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')

    // 4) 核对会话：**不切会话、不改 localStorage**，对不上就失败
    const probe = await readJson(cdp, conversationExpression())
    if (!probe) return result('读不到页面状态（Runtime.evaluate 没拿回可用的 JSON）')
    if (probe.error) return result(`读页面状态时页面报错：${String(probe.error)}`)
    const displayed = String(probe.session ?? '').trim()
    facts.displayedSessionId = displayed || null
    facts.phase = String(probe.phase ?? '').trim() || null
    const wanted = textOf(input.sessionId)
    if (wanted && displayed !== wanted) {
      return result(displayed
        ? `当前显示的是 ${displayed}，不是 ${wanted}；要么切过去，要么用 shot_session`
        : `页面上没读到当前会话（[data-conversation-content] 没有 data-conversation-session），不是 ${wanted}；`
          + '要么切过去，要么用 shot_session')
    }
    const sessionId = wanted ?? (displayed || null)
    facts.sessionId = sessionId
    facts.sessionUnknown = !sessionId

    const prefix = textOf(input.prefix) ?? livePrefix(sessionId)
    facts.prefix = prefix

    // 5) 主题：先读现在是什么（**当前主题优先**的那一张不切，闪一下的窗口最短）
    const before = themeTriple(probe.theme)
    facts.themeBefore = before
    const currentScheme = schemeOfTheme(probe.theme)
    facts.currentScheme = currentScheme

    // 5.1) 显式要求等：等到"停止生成"消失（有界 30 秒；等不到就照拍并如实标注）
    if (waitForIdle) {
      const idleStartedAt = Date.now()
      for (;;) {
        const busy = await runBoolean(cdp, generatingExpression(), { strict: false })
        if (!busy) break
        if (Date.now() - idleStartedAt >= IDLE_WAIT_MS) break
        await delay(IDLE_POLL_MS)
      }
      facts.idleWaitMs = Math.max(0, Date.now() - idleStartedAt)
      // 等的时候使用者可能换了会话：换了就不能拍（否则拍的不是他以为的那个）。
      const again = await readJson(cdp, conversationExpression())
      const stillDisplayed = String(again?.session ?? '').trim()
      if (sessionId && stillDisplayed && stillDisplayed !== sessionId) {
        return result(`等待生成期间会话变了：现在是 ${stillDisplayed}，不是 ${sessionId}；请重新拍一次`)
      }
    }

    // 6) 逐张拍
    const plan = liveThemePlan(theme, currentScheme)
    for (const step of plan) {
      let changed = false
      try {
        if (step.switchTheme) {
          const switched = await runBoolean(cdp, themeScript(normalizeScheme(step.scheme)))
          if (!switched) throw new Error('切主题的脚本返回 false（页面拒绝或报错）')
          changed = true
          facts.themeSwitches += 1
          facts.themePath.push(step.scheme)
          await delay(THEME_SETTLE_MS)
        }
        // 快门那一刻是不是还在生成：只读判断，不打断、不等。
        if (await runBoolean(cdp, generatingExpression(), { strict: false })) facts.generating = true
        const shot = await cdp.send('Page.captureScreenshot', {
          format: 'png',
          captureBeyondViewport: fullPage,
          fromSurface: true,
        })
        const buffer = Buffer.from(String(shot?.data || ''), 'base64')
        if (buffer.length === 0) throw new Error('captureScreenshot 返回了空图（没有 data）')
        const file = path.join(outDir, `${prefix}-${step.scheme ?? 'current'}-${stamp()}.png`)
        await fs.mkdir(outDir, { recursive: true })
        await fs.writeFile(file, buffer)
        const size = pngSize(buffer)
        shots.push({
          scheme: step.scheme ?? null,
          file,
          bytes: buffer.length,
          width: size.width,
          height: size.height,
          sessionId,
          themeChanged: changed,
        })
        if (changed) facts.themeChanged = true
      } catch (error) {
        failures.push({ scheme: step.scheme ?? null, error: messageOf(error) })
      }
    }

    // 7) 还原主题（切换过才做），并**必须回读复核**真的回到原样
    if (facts.themeSwitches > 0) {
      facts.themeChanged = true
      const restored = await runBoolean(cdp, restoreThemeScript(before), { strict: false })
      if (!restored) {
        facts.themeRestored = false
        facts.restoreError = '还原主题的脚本返回 false（页面拒绝或报错）'
      } else {
        // 还原脚本说 true 不算数：**必须回读**三件套（src / colorScheme / body 的 dark 标记）。
        // 读不到（页面没响应/超时）→ null（"没确认"，不是"已还原"）；读到但不一致 → false。
        const after = await readJson(cdp, conversationExpression())
        if (!after) {
          facts.themeRestored = null
          facts.restoreError = '还原后没能回读确认（页面没响应）'
        } else {
          const back = themeTriple(after.theme)
          facts.themeAfter = back
          facts.themeRestored = back.src === before.src
            && back.colorScheme === before.colorScheme
            && back.dark === before.dark
          if (!facts.themeRestored) {
            facts.restoreError = `还原后是 ${JSON.stringify(back)}，原样是 ${JSON.stringify(before)}`
          }
        }
      }
    }

    return result()
  } catch (error) {
    return result(`实拍过程出错：${messageOf(error)}`)
  } finally {
    // 只断这条连接：不起进程，所以没有别的要收。
    if (cdp && typeof cdp.close === 'function') {
      try {
        cdp.close()
      } catch {
        /* 已经断了就算了 */
      }
    }
  }
}

/** 主题取值 → 人话。 */
function schemeWord(scheme) {
  if (scheme === 'dark') return '夜间'
  if (scheme === 'light') return '日间'
  return '未知'
}

function themeLabelOf(theme, scheme) {
  if (theme === 'both') return '日夜各一张'
  if (theme === 'dark') return '夜间'
  if (theme === 'light') return '日间'
  return scheme === 'dark' ? '夜间（当前主题）' : (scheme === 'light' ? '日间（当前主题）' : '当前主题')
}

/**
 * 摘要：一眼看出拍了什么、拍的到底是谁、主题动没动过、有没有拍成中间态。
 *
 * @param {{ ok: boolean, shots: object[], failures: object[], summaryFacts: object }} result
 * @returns {string}
 */
export function describeLive(result) {
  const facts = result?.summaryFacts ?? {}
  const shots = Array.isArray(result?.shots) ? result.shots : []
  const failures = Array.isArray(result?.failures) ? result.failures : []
  const seconds = (Math.max(0, Number(facts.elapsedMs) || 0) / 1000).toFixed(1)
  const parts = []

  if (shots.length) {
    const files = shots.map((shot) => shot.file ?? '(没给路径)').join('、')
    const scheme = shots.length === 1 ? shots[0].scheme : null
    const who = facts.sessionId
      ? `会话 ${facts.sessionId}${facts.phase ? `（${facts.phase}）` : ''}`
      : '没读到当前会话 id（图照拍，没能核对是哪个会话）'
    parts.push(`拍到使用者此刻的界面 ${shots.length} 张：${files}`
      + `（${who}，${themeLabelOf(facts.theme, scheme)}，用时 ${seconds} 秒）`)
  } else {
    parts.push(`没有拍到图（用时 ${seconds} 秒）`)
  }

  if (facts.themeSwitches > 0) {
    const what = facts.theme === 'both' ? '日夜各一张' : (facts.theme === 'dark' ? '夜间' : '日间')
    const from = schemeWord(facts.currentScheme)
    const path = Array.isArray(facts.themePath) ? facts.themePath.map(schemeWord).join(' → ') : ''
    const line = `为拍${what}切换过 ${facts.themeSwitches} 次主题`
      + (from === '未知' ? '' : `（原本${from}${path ? ` → ${path}` : ''}）`)
    if (facts.themeRestored === true) {
      const landed = schemeWord(schemeOfTheme(facts.themeAfter) ?? facts.currentScheme)
      parts.push(`${line}，拍完已还原${landed === '未知' ? '' : `为${landed}`}`)
    } else if (facts.themeRestored === false) {
      parts.push(`${line}，**还原没成功**`
        + `${facts.restoreError ? `：${facts.restoreError}` : ''}；界面主题可能停在切换后的状态，请看一眼`)
    } else {
      // 还原脚本说成功、但回读不到页面：**不能报"已还原"**，只能说没确认。
      parts.push(`${line}，还原后没能回读确认（页面没响应），请看一眼界面主题`)
    }
  }

  if (facts.generating) parts.push(GENERATING_NOTE)

  // 排队那句由 `index.js` 的 `noteQueue` 补（`facts` 里没有 `queuedMs`，这里不再重复判断）。

  if (failures.length) {
    const detail = failures
      .map((failure) => `${failure.scheme ?? '未知方案'}（${failure.error ?? '没有原因'}）`)
      .join('；')
    parts.push(`失败 ${failures.length} 张：${detail}`)
  }

  if (!shots.length) {
    if (facts.reason) parts.push(facts.reason)
    if (facts.nextStep) parts.push(facts.nextStep)
  }
  return parts.join('；')
}

// 主题相关的纯函数放在 `wait.mjs`（那里已有 themeScript）；这里再导出一次，方便测试直接拿。
export { liveThemePlan, restoreThemeScript, schemeOfTheme }
