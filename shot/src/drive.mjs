/**
 * shot/src/drive.mjs —— 在**自己起的 headless 浏览器**里点、打字、滚动（`shot_act` 的引擎）。
 *
 * 一次 `runActions` 的顺序：
 *   校验目标地址（拒 file://）→ 选空闲端口 → 建临时 profile → spawn（`--headless=new` + `windowsHide`）
 *   → 等调试口 → 连**浏览器级** CDP → 断言"这条连接只可能是刚起的那个浏览器"
 *   → 建独立 browser context → `Target.createTarget({url})` 开页（**唯一的开页方式**）
 *   → attach flatten → `Page.enable` / `Runtime.enable` / 设视口 → 等页面就绪（见 `waitForReady`）
 *   → 逐条动作（输入原语在 `act-input.mjs`）
 *   → 无论成败都在 finally 里 `cleanup(...)` 杀进程、删临时 profile（**只调一次**）。
 *
 * 铁律（违反即返工，改这个文件前先读一遍）：
 *   1. **绝不驱动真渲染器**。`shot_live` 连的是使用者的窗口（`dsh-app://`），在那个上面点鼠标 / 打字
 *      等于直接动他的界面。本文件**不读** `<DSH_HOME>/webview/cdp-port.txt`、不接受任何外部端口，
 *      端口一律来自 `freePort()` 并立刻断言 WebSocket 地址就是 `127.0.0.1:<那个端口>`。
 *      换句话说：这里能连到的只有本函数刚刚 spawn 出来的那个进程。
 *   2. 起浏览器必须 `--headless=new` + `windowsHide: true`（CUI 子进程不带它会弹控制台抢焦点）。
 *   3. 开页只用 `Target.createTarget({url})`：不用任何"导航 / 重载"类调用（会崩宿主）。
 *   4. 失败不中断（超时除外），每步独立记 `{ index, type, ok, ms, detail }`。
 *
 * 分层：地址闸门 / 动作归一 / 安全闸门在 `act-plan.mjs`（纯函数）；
 * 点 / 打字 / 滚 / 断言 / 截图在 `act-input.mjs`；本文件只负责会话生命周期。
 * 两层的导出在这里**原样再导出**一份，调用方与测试只认 `drive.mjs` 也能拿到全套。
 *
 * **注入点**（全部可选，缺省用真实实现；单测给假件就不会起浏览器、不出网）：
 *   `spawn` / `cdpFactory` / `cleanup` / `fs` / `now` / `freePort` / `waitForCdp` / `findBrowser` / `browserPath`。
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { mkdirSync as nodeMkdirSync, mkdtempSync as nodeMkdtempSync, writeFileSync as nodeWriteFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Cdp, delay, freePort as realFreePort } from './cdp.mjs'
import { browserArgs, findBrowser as realFindBrowser, waitForCdp as realWaitForCdp } from './browser.mjs'
import { browserPidOf, cleanupBrowser as realCleanupBrowser, killTree } from './cleanup.mjs'
import { gateOf, guardError, planActions, resolveTarget, textOf } from './act-plan.mjs'
import { currentUrl, evaluate, runOne } from './act-input.mjs'

export {
  ACTION_TYPES,
  MAX_ACTIONS,
  MAX_WAIT_MS,
  gateOf,
  guardError,
  keyOf,
  mutating,
  normalizeActions,
  planActions,
  resolveTarget,
} from './act-plan.mjs'
export { evaluate, runOne } from './act-input.mjs'

/** 默认值集中放这里，避免两处不一致。 */
export const DRIVE_DEFAULTS = Object.freeze({
  width: 1440,
  height: 900,
  timeoutMs: 60000,
})

/**
 * 等页面就绪的上限（页面自己很慢时不把整次调用拖死）。
 *
 * 真机实测：`Target.createTarget({url})` 之后页面**先停在 `about:blank` 约 1.0–1.3 秒**，
 * 而 `about:blank` 一出生 `document.readyState` 就是 `complete`，所以"只看 readyState"
 * 会立刻返回、把动作全打在空白页上（4ms 失败、截图全白）。5 秒对真页面绰绰有余。
 */
const READY_WAIT_MS = 5000

/** 轮询间隔（100–150ms：够密，又不至于把 CDP 打满）。 */
const POLL_MS = 120

/** 一行人话。 */
function messageOf(error) {
  return String(error?.message ?? error ?? '未知错误')
}

/** 文件名里的时间戳：可排序、无冒号（Windows 不允许）。 */
function stamp(date) {
  return date.toISOString().replace(/[:.]/g, '-')
}

function positive(value, fallback) {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback
}

// ---------------------------------------------------------------------------
// 浏览器会话
// ---------------------------------------------------------------------------

/**
 * 断言：这条 CDP 连接**只可能是本函数刚 spawn 的那个 headless 浏览器**。
 *
 * 三条一起看，任一不符就抛（宁可这次失败，也不许把动作发到别的窗口上）：
 *   1. WebSocket 地址必须是 `127.0.0.1:<刚拿到的那个端口>`；
 *   2. 地址里不许出现 `dsh-app`（那是使用者的真渲染器）；
 *   3. 进程侧：spawn 出来的 child 句柄有效。
 */
function assertOwnHeadlessOnly({ wsUrl, port, child }) {
  const prefix = `ws://127.0.0.1:${port}/`
  if (typeof wsUrl !== 'string' || !wsUrl.startsWith(prefix)) {
    throw new Error(`内断言失败：CDP 地址不是刚起的那个浏览器（期望以 ${prefix} 开头，收到 ${String(wsUrl)}）`)
  }
  if (/dsh-app/i.test(wsUrl)) {
    throw new Error('内断言失败：CDP 地址指向 dsh-app（使用者的真渲染器），本工具只允许操作自己起的 headless 浏览器')
  }
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) {
    throw new Error('内断言失败：没有我们自己 spawn 的浏览器子进程句柄')
  }
}

/**
 * 这个地址算不算"空白页"：`about:blank` / `about:srcdoc` / `data:` 都算。
 *
 * 为什么要单独抽出来：`Target.createTarget({url})` 之后页面**先停在 `about:blank`**
 * （真机约 1.0–1.3 秒），而 `about:blank` 的 `readyState` 一出生就是 `complete`。
 * 判"离开空白页"必须能认出这三种形态；目标**本身**就是空白页时这条要求要被跳过。
 *
 * @param {unknown} url 页面地址（`location.href` 或目标地址）
 * @returns {boolean} 空白页 → true
 */
export function isBlankish(url) {
  const text = String(url ?? '').trim().toLowerCase()
  if (!text) return true // 读不到地址（页面还没建好）按空白页算
  if (text === 'about:blank' || text === 'about:srcdoc') return true
  // `about:` 的其他页（about:version 之类）也算空白：它们没有可操作的 DOM。
  if (text === 'about:' || text.startsWith('about:blank?') || text.startsWith('about:blank#')) return true
  return text.startsWith('data:')
}

/**
 * 这个地址是不是**初始空白页**：空串 / 读不到 / `about:blank`（含 `?…` / `#…` 变体）/ `about:srcdoc`。
 *
 * 与 `isBlankish` 的差别是**故意的**，别合并：`isBlankish` 回答"这页有没有可操作的 DOM"，
 * 所以它把 `data:` 也算空白；这里回答的是另一个问题——"页面还是不是 `Target.createTarget`
 * 之后那个一出生就 `complete` 的空白页"。`data:` 目标是**真的目标页**，必须等它到达；
 * 拿 `isBlankish` 当这个判据会让 `data:` 目标的"必须离开空白页"整条失效，
 * 于是只剩 `readyState`、首轮就判就绪，动作全打在初始空白页上（真机静默失败）。
 *
 * @param {unknown} url 页面地址（`location.href` 或目标地址）
 * @returns {boolean} 还是初始空白页 → true
 */
export function isAboutBlank(url) {
  const text = String(url ?? '').trim().toLowerCase()
  if (!text) return true // 读不到地址（页面还没建好）按初始空白页算
  if (text === 'about:blank' || text === 'about:srcdoc') return true
  return /^about:(blank|srcdoc)[?#]/.test(text)
}

/**
 * 目标是不是内联 `data:` 文档（只看前缀）：`data:text/html,` 空 body 也是**合法**内联文档，
 * 它到达即成型、不要求 body 子节点；但它**不是**初始空白页，条件 1（必须等到达）照样要过。
 * 拿 `isBlankish(targetUrl)` 当跳过判据会把这两件事一起绕掉（真机静默失败的原因）。
 *
 * @param {unknown} url 目标地址
 * @returns {boolean} 是 `data:` → true
 */
export function isDataUrl(url) {
  return String(url ?? '').trim().toLowerCase().startsWith('data:')
}

/** 页面就绪探针：一次求值同时拿地址 / readyState / body 子节点数（少一次往返）。 */
const READY_PROBE = `(() => {
  const href = String(location.href || '');
  const state = String(document.readyState || '');
  const body = document.body;
  return JSON.stringify({ href, state, children: body ? body.children.length : -1 });
})()`

/**
 * 等页面**真的到了目标页**，再返回。
 *
 * 就绪条件（三条同时满足）：
 *   1. `location.href` **已经离开初始空白页**（`isAboutBlank` 为假）——**目标本身就是 `about:blank`
 *      时跳过这条**（`Target.createTarget` 之后它一出生就 `complete`，等它没有意义）。
 *      注意这里用的是 `isAboutBlank` 而**不是** `isBlankish`：`data:` 目标是真的目标页，
 *      拿 `isBlankish` 当判据会让这条整条失效，只剩 readyState → 首轮就"就绪"（真机静默失败）；
 *   2. `document.readyState === 'complete'`；
 *   3. `document.body && document.body.children.length > 0`（防"文档完备但还没渲染"）——
 *      **目标是 `about:blank` 时跳过**（空白页永远没有子节点，要求它等于白等满整个预算）；
 *      **目标是 `data:` 时也跳过**（内联文档解析完即成型，空 body 的 `data:text/html,` 是合法的，
 *      而它确实"已经到达"——条件 1 会保证这一点）。
 *
 * 第 4 个参数 `targetUrl` 是**必要条件**，不是可选装饰：调用处漏传会让 `targetIsAboutBlank` 恒真，
 * 条件 1 与条件 3 一起失效、空白页又被当成"立刻就绪"——真机上就这样静默失效过一次
 * （`test/act-ready.test.mjs` 里有一条用例专门钉住"调用处必须把它传进来"）。
 *
 * 有界：最多等 `min(READY_WAIT_MS, 剩余预算)`，**超时不抛错**——
 * 返回 `{ ready:false, reason }`，让后续步骤照跑（与"某步失败后续照跑"同一语义），
 * 理由由调用方写进结果，不假装成功。
 *
 * 只用 `Runtime.evaluate` 轮询；**不用任何导航类 CDP 方法**（那几样实测会把宿主拖崩）。
 *
 * @returns {Promise<{ ready: boolean, reason: string | null, waitedMs: number, url: string | null }>}
 */
async function waitForReady(cdp, pageSessionId, deadline, targetUrl, now = Date.now) {
  const startedAt = now()
  const budget = Math.max(0, Math.min(READY_WAIT_MS, deadline - startedAt))
  const targetGiven = typeof targetUrl === 'string' && targetUrl.trim() !== ''
  // 只有"目标就是初始空白页"才跳过条件 1。`data:` 目标是真页面，必须等它到达（见 isAboutBlank 的注释）。
  const targetIsAboutBlank = !targetGiven || isAboutBlank(targetUrl)
  // 条件 3 只对"真网页"生效：空白目标与内联 `data:` 文档都不要求 body 子节点
  // （`data:text/html,` 是合法内联文档，要求"渲染出内容"等于白等满整个预算）。
  // 注意两者的**条件 1 不同**：`about:blank` 连"等到达"也跳过，`data:` 必须等（见下）。
  const needChildren = !targetIsAboutBlank && !isDataUrl(targetUrl)
  let lastHref = null
  let lastState = null
  let lastChildren = -1

  for (;;) {
    const probe = await evaluate(cdp, pageSessionId, READY_PROBE)
    if (!probe.error) {
      let reading = null
      try {
        reading = JSON.parse(String(probe.value ?? ''))
      } catch {
        reading = null
      }
      if (reading && typeof reading === 'object') {
        lastHref = typeof reading.href === 'string' ? reading.href : lastHref
        lastState = typeof reading.state === 'string' ? reading.state : lastState
        lastChildren = Number.isFinite(reading.children) ? reading.children : lastChildren
      }
      // 条件 1：目标不是初始空白页时，必须已经离开初始空白页（这就是那次真机缺陷）。
      // 判据必须是 `isAboutBlank(lastHref)` 而**不是** `isBlankish(lastHref)`：后者把 `data:` 也算空白，
      // 于是 `data:` 目标永远"没离开"、只能等到超时（另一半的真机缺陷）。
      // `data:` 目标在这里**不**被跳过：它是真的目标页，跳过了就只剩 readyState、
      // 而初始 about:blank 一出生就是 complete → 首轮"就绪"、动作全打在空白页上。
      const leftBlank = targetIsAboutBlank || !isAboutBlank(lastHref)
      // 条件 2：文档完备。条件 3：body 有子节点（只有真正的网页才要求）。
      if (leftBlank && lastState === 'complete' && (!needChildren || lastChildren > 0)) {
        return { ready: true, reason: null, waitedMs: now() - startedAt, url: lastHref }
      }
    }
    const waited = now() - startedAt
    if (waited >= budget) {
      let reason
      if (probe.error) {
        reason = `页面在 ${waited}ms 内没能求值（${probe.error}）`
      } else if (!targetIsAboutBlank && isAboutBlank(lastHref)) {
        // 目标不是初始空白页，却还停在它上面：这是必须说清的那种失败（不许静默判成功）。
        reason = `页面在 ${waited}ms 内没有离开 ${lastHref || 'about:blank'}（目标 ${targetUrl}），后续步骤可能打在空白页上`
      } else if (needChildren && !(lastChildren > 0)) {
        reason = `页面在 ${waited}ms 内没有就绪（readyState=${lastState ?? '未知'}，body 子节点=${lastChildren}，地址 ${lastHref ?? '未知'}）`
      } else {
        // 空白目标 / 内联文档：不要求 body 子节点，超时的理由只能是 readyState 没完备。
        reason = `页面在 ${waited}ms 内没有就绪（readyState=${lastState ?? '未知'}，地址 ${lastHref ?? '未知'}）`
      }
      return { ready: false, reason, waitedMs: waited, url: lastHref }
    }
    await delay(POLL_MS)
  }
}

/**
 * 定这次用哪个浏览器：`browser`（对象或路径）> `browserPath` > `findBrowser(env)`。
 * @returns {Promise<{ ok: true, path: string } | { ok: false, reason: string }>}
 */
async function pickBrowser(opts, url) {
  const direct = typeof opts.browser === 'string' ? opts.browser : (typeof opts.browser?.path === 'string' ? opts.browser.path : null)
  const given = textOf(direct) ?? textOf(opts.browserPath)
  if (given) return { ok: true, path: given }
  const find = typeof opts.findBrowser === 'function' ? opts.findBrowser : realFindBrowser
  let found
  try {
    found = await find(opts.env ?? process.env)
  } catch (error) {
    return { ok: false, reason: `找浏览器时抛错：${messageOf(error)}` }
  }
  const foundPath = typeof found?.path === 'string' ? textOf(found.path) : null
  if (foundPath) return { ok: true, path: foundPath }
  return { ok: false, reason: String(found?.reason || `没找到可用的浏览器（要打开 ${url}）`) }
}

/**
 * 起会话、建 context、开页、attach：返回页面会话 id、context id，以及"页面到底就绪没有"。
 *
 * `ready` 里 `ready:false` **不是异常**：它表示页面在自己的预算内没到目标页
 * （最典型：仍是 `about:blank`）。后续步骤照跑，`reason` 由调用方写进结果与摘要。
 */
async function openPage({ cdp, target, width, height, deadline }) {
  const created = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })
  const browserContextId = created?.browserContextId || null
  // 唯一的开页方式：建一个 target 并直接给它地址。
  // 不用任何"导航 / 重载"类调用 —— 那几样实测会把宿主拖崩。
  const page = await cdp.send(
    'Target.createTarget',
    browserContextId ? { url: target.url, browserContextId } : { url: target.url },
  )
  const targetId = String(page?.targetId || '')
  if (!targetId) throw new Error('Target.createTarget 没返回 targetId')

  const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  const pageSessionId = String(attached?.sessionId || '')
  if (!pageSessionId) throw new Error(`attachToTarget 没给出会话 id（target ${targetId}）`)

  await cdp.send('Page.enable', {}, pageSessionId)
  await cdp.send('Runtime.enable', {}, pageSessionId)
  await cdp.trySend('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, pageSessionId)
  const ready = await waitForReady(cdp, pageSessionId, deadline, target.url)
  return { pageSessionId, browserContextId, ready }
}

/** 一句话结论：几步成、几步败、页面是哪、截图在哪；被闸门挡下的单独点名。 */
function summarize({ steps, blocked, url, title, dshGui, files, stopReason, elapsedMs, readyWarning }) {
  const parts = []
  const seconds = (Math.max(0, Number(elapsedMs) || 0) / 1000).toFixed(1)
  const done = steps.filter((step) => step.ok === true).length
  parts.push(`${done}/${steps.length} 步成功（用时 ${seconds} 秒）`)
  parts.push(dshGui ? `操作的是 DSH 界面（后台 headless，没动你的窗口）：${url ?? '地址未知'}` : `页面：${url ?? '地址未知'}`)
  if (title) parts.push(`标题「${title}」`)
  if (readyWarning) parts.push(`页面没就绪：${readyWarning}`)
  const failed = steps.filter((step) => step.ok !== true)
  if (failed.length) {
    parts.push(`失败 ${failed.length} 步：${failed
      .map((step) => `第 ${step.index} 步 ${step.type}（${step.detail || '没有原因'}）`)
      .join('；')}`)
  }
  if (blocked.length) {
    parts.push(`被闸门挡下 ${blocked.length} 步：${blocked.map((item) => `第 ${item.index + 1} 步 ${item.type}（${item.reason}）`).join('；')}`)
  }
  if (files.length) parts.push(`截图 ${files.length} 张：${files.join('、')}`)
  if (stopReason) parts.push(stopReason)
  return parts.join('；')
}

/**
 * 主入口：在一次独立的 headless 会话里顺序执行一串动作。
 *
 * @param {object} [options]
 * @param {{ path: string, name?: string } | string} [options.browser] 已算好的浏览器（测试直接传它）
 * @param {string} [options.browserPath] 覆盖 `findBrowser` 的路径
 * @param {Function} [options.findBrowser] 默认 `browser.mjs` 的 `findBrowser`（拿不到就回落它）
 * @param {Record<string, string | undefined>} [options.env] 传给 `findBrowser`
 * @param {Function} [options.spawn] 默认 `node:child_process` 的 `spawn`
 * @param {(wsUrl: string, o?: object) => Promise<any>} [options.cdpFactory] 默认 `Cdp.connect`
 * @param {Function} [options.cleanup] 默认 `cleanup.mjs` 的 `cleanupBrowser`（**只调一次**，在 finally 里）
 * @param {{ mkdirSync: Function, writeFileSync: Function, mkdtempSync: Function }} [options.fs] 默认 `node:fs`
 * @param {() => number} [options.now] 默认 `Date.now`
 * @param {Function} [options.freePort] 默认 `cdp.mjs` 的 `freePort`
 * @param {Function} [options.waitForCdp] 默认 `browser.mjs` 的 `waitForCdp`
 * @param {string} [options.url] 要打开的地址；不给就是 `about:blank`
 * @param {string} [options.sessionId] 给了就用 `origin`（DSH GUI）并忽略 `url`
 * @param {string} [options.origin] DSH GUI 的地址（`index.js` 用 `connection.authenticatedUrl()` 取）
 * @param {object[]} [options.actions] 1–40 条动作（必填；空 / 超 40 → 整次失败）
 * @param {number} [options.width] 默认 1440
 * @param {number} [options.height] 默认 900
 * @param {string} [options.outDir] 截图输出目录
 * @param {number} [options.timeoutMs] 默认 60000
 * @param {boolean} [options.confirm] 给 DSH 会话发消息的步骤必须显式 true
 * @returns {Promise<{
 *   ok: boolean,
 *   summary: string,
 *   url: string | null,
 *   title: string | null,
 *   origin: string | null,
 *   sessionId: string | null,
 *   outDir: string,
 *   elapsedMs: number,
 *   steps: Array<{ index: number, type: string, ok: boolean, ms: number, detail: string }>,
 *   blocked: Array<{ index: number, type: string, reason: string }>,
 *   files: string[],
 *   stepUrls: Array<string | null>,
 *   stopReason: string | null,
 *   cleanupWarning: string | null,
 *   readyWarning: string | null,
 * }>} 每步 `index` **从 1 起**；`blocked[].index` 是 action 的**数组下标（从 0 起）**。
 *   `readyWarning` 非空表示"开页后页面没在预算内到目标页"（典型：仍停在 `about:blank`），
 *   这不是异常：动作照跑，但结果与摘要都会点出来，不假装一切正常。
 */
export async function runActions(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  // ---- 注入点：代码里**所有**起进程 / 连 CDP / 收尾 / 写文件 / 取时间都只走这几个变量 ----
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const startedAt = now()
  const fs = {
    mkdirSync: typeof opts.fs?.mkdirSync === 'function' ? opts.fs.mkdirSync : nodeMkdirSync,
    writeFileSync: typeof opts.fs?.writeFileSync === 'function' ? opts.fs.writeFileSync : nodeWriteFileSync,
    mkdtempSync: typeof opts.fs?.mkdtempSync === 'function' ? opts.fs.mkdtempSync : nodeMkdtempSync,
  }
  const spawnImpl = typeof opts.spawn === 'function' ? opts.spawn : nodeSpawn
  const cdpFactory = typeof opts.cdpFactory === 'function' ? opts.cdpFactory : (wsUrl, o) => Cdp.connect(wsUrl, o)
  const cleanup = typeof opts.cleanup === 'function' ? opts.cleanup : realCleanupBrowser
  const freePort = typeof opts.freePort === 'function' ? opts.freePort : realFreePort
  const waitForCdp = typeof opts.waitForCdp === 'function' ? opts.waitForCdp : realWaitForCdp

  const width = Math.round(positive(opts.width, DRIVE_DEFAULTS.width))
  const height = Math.round(positive(opts.height, DRIVE_DEFAULTS.height))
  const timeoutMs = positive(opts.timeoutMs, DRIVE_DEFAULTS.timeoutMs)
  const outDir = textOf(opts.outDir) ?? path.join(tmpdir(), 'dsh-shot')
  const deadline = startedAt + timeoutMs

  const result = {
    ok: false,
    summary: '',
    url: null,
    title: null,
    origin: textOf(opts.origin),
    sessionId: textOf(opts.sessionId),
    outDir,
    steps: [],
    blocked: [],
    files: [],
    stepUrls: [],
    stopReason: null,
    cleanupWarning: null,
    readyWarning: null,
    elapsedMs: 0,
  }

  let child = null
  let profileDir = null
  let cdp = null
  let watchdog = null
  let browserContextId = null
  let browserPid = null
  let timedOut = false

  try {
    const target = resolveTarget({ url: opts.url, origin: opts.origin, sessionId: opts.sessionId })
    if (!target.ok) throw guardError(target.reason, 'call')
    result.url = target.url

    const plan = planActions(opts.actions, { confirm: opts.confirm === true, dshGui: target.dshGui === true })
    if (!plan.ok) throw guardError(plan.reason, 'call')
    result.blocked = plan.blocked.map((item) => ({ ...item }))

    const browser = await pickBrowser(opts, target.url)
    if (!browser.ok) throw new Error(browser.reason)
    if (typeof WebSocket !== 'function' && typeof opts.cdpFactory !== 'function') {
      throw new Error('这个 Node 没有全局 WebSocket（需要 Node 22+）')
    }

    const left = (cap) => Math.max(500, Math.min(cap, deadline - now()))

    // ---- 起一个只属于这次调用的浏览器（不碰使用者窗口、不读任何外部调试口的端口文件）----
    const port = await freePort()
    profileDir = fs.mkdtempSync(path.join(tmpdir(), 'dsh-shot-act-'))
    child = spawnImpl(browser.path, browserArgs({ port, profileDir, width, height }), {
      stdio: 'ignore',
      windowsHide: true, // 不能省：CUI 子进程不带它会弹控制台并抢走前台焦点
    })
    if (child && typeof child.once === 'function') {
      const spawnFailure = new Promise((_, reject) => {
        child.once('error', (error) => reject(new Error(`浏览器进程起不来（${browser.path}）：${error.message}`)))
      })
      // 万一调试口先应答、后面才来 error，这个 Promise 就没人 await：挂个空 catch 免得变成未处理拒绝。
      spawnFailure.catch(() => {})
    }

    watchdog = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, Math.max(1000, timeoutMs))

    const version = await waitForCdp(port, { timeoutMs: left(15000), intervalMs: 150 })
    const wsUrl = String(version?.webSocketDebuggerUrl || '')
    if (!wsUrl) throw new Error(`调试口 ${port} 没给出 webSocketDebuggerUrl`)
    assertOwnHeadlessOnly({ wsUrl, port, child })

    cdp = await cdpFactory(wsUrl, { timeoutMs: left(15000), requestTimeoutMs: 25000 })
    browserPid = await browserPidOf(cdp)

    const opened = await openPage({ cdp, target, width, height, deadline })
    const pageSessionId = opened.pageSessionId
    browserContextId = opened.browserContextId
    // 页面没在预算内到目标页（典型：仍停在 about:blank）→ 记下来，动作照跑，但摘要要说清。
    if (opened.ready && opened.ready.ready !== true) {
      result.readyWarning = String(opened.ready.reason ?? '页面没有就绪（没有更多原因）')
    }

    const runtime = {
      width,
      height,
      outDir,
      fs,
      stamp: stamp(new Date(now())),
      stepIndex: 0,
      files: result.files,
    }

    // ---- 逐条动作（失败不中断；超时才停）----
    for (let index = 0; index < plan.actions.length; index += 1) {
      let action = plan.actions[index]
      const stepIndex = index + 1
      runtime.stepIndex = stepIndex
      // 每步只记契约里的五个字段；"操作前的地址"单独记在顶层 stepUrls。
      const step = { index: stepIndex, type: action.type, ok: false, ms: 0, detail: '' }
      result.stepUrls.push(await currentUrl(cdp, pageSessionId))

      if (now() >= deadline) {
        timedOut = true
        step.detail = `整次调用超时（${timeoutMs}ms），这条没执行`
        result.steps.push(step)
        result.stopReason = `超时（${timeoutMs}ms），第 ${stepIndex} 条起没执行`
        break
      }

      // wait 不能把整次调用拖过 deadline：按剩余预算截断，并把这次记为超时（如实反映）。
      let clamped = false
      if (action.type === 'wait') {
        const remaining = Math.max(0, deadline - now())
        const asked = Number(action.ms)
        if (Number.isFinite(asked) && asked > remaining) {
          action = { ...action, ms: remaining }
          clamped = true
        }
      }

      // 闸门已挡下的步不会再执行（但照样进 steps，好让调用方看清"这一步没动"）。
      if (gateOf(action, index, { confirm: opts.confirm === true, dshGui: target.dshGui === true })) {
        step.detail = '被安全闸门挡下（见 blocked）'
        result.steps.push(step)
        continue
      }

      const stepStartedAt = now()
      try {
        const one = await runOne(cdp, pageSessionId, action, runtime)
        step.ok = one.ok === true
        step.detail = clamped ? `${one.detail}（被整次调用的 ${timeoutMs}ms 上限截断）` : String(one.detail ?? '')
      } catch (error) {
        step.ok = false
        step.detail = `执行出错：${messageOf(error)}`
      }
      step.ms = Math.max(0, now() - stepStartedAt)
      result.steps.push(step)
      if (clamped) {
        timedOut = true
        result.stopReason = `超时（${timeoutMs}ms）：wait 被截断，后面的动作没执行`
        break
      }
    }

    // 收尾读数：最终地址与标题（"我操作的是哪个页面"的凭据）
    const finalUrl = await currentUrl(cdp, pageSessionId)
    if (finalUrl) result.url = finalUrl
    const finalTitle = await evaluate(cdp, pageSessionId, '(() => String(document.title || ""))()')
    if (!finalTitle.error) result.title = String(finalTitle.value ?? '') || null

    // 连最后一步都跑完了、但总时长已经超预算：这次也算没按预算完成（不假装成功）。
    if (!result.stopReason && now() > deadline) {
      timedOut = true
      result.stopReason = `超时（${timeoutMs}ms）：动作都执行了，但整次调用超出了上限`
    }

    const failed = result.steps.filter((step) => step.ok !== true)
    result.ok = failed.length === 0 && result.steps.length > 0 && !timedOut
    result.summary = summarize({
      steps: result.steps,
      blocked: result.blocked,
      url: result.url,
      title: result.title,
      dshGui: target.dshGui === true,
      files: result.files,
      stopReason: result.stopReason,
      readyWarning: result.readyWarning,
      elapsedMs: now() - startedAt,
    })
  } catch (error) {
    result.ok = false
    // 整批闸门（file:// / actions 为空 / 超 40 / 地址非法）→ 整次失败、`steps: []`、原因进 blocked。
    if (error?.blockedEntry) {
      result.blocked = [{ ...error.blockedEntry }]
      result.stopReason = error.blockedEntry.reason
      result.summary = `拒绝执行：${error.blockedEntry.reason}`
    } else {
      result.stopReason = timedOut ? `超时（${timeoutMs}ms）：浏览器已强制结束` : messageOf(error)
      result.summary = timedOut
        ? `超时（${timeoutMs}ms）：浏览器已强制结束，没跑完的动作都在 steps 里标了`
        : `没跑起来：${result.stopReason}`
    }
  } finally {
    if (watchdog) clearTimeout(watchdog)
    try {
      if (cdp && browserContextId) await cdp.trySend('Target.disposeBrowserContext', { browserContextId })
      if (cdp && typeof cdp.close === 'function') cdp.close()
    } catch {
      /* 连接已经断了 */
    }
    // 无论成败都收尾（成功 / 失败 / 超时 / 被闸门挡，finally 里**只调一次**）：
    // 杀真正的浏览器（pid 来自 CDP）→ 杀启动器 → 等退出 → 删临时 profile。
    try {
      const outcome = await cleanup({ child, browserPid, profileDir })
      if (outcome?.cleanupWarning) {
        result.cleanupWarning = String(outcome.cleanupWarning)
        result.summary = `${result.summary}；${result.cleanupWarning}`
      }
    } catch (error) {
      result.cleanupWarning = `收尾时抛错（可能有残留进程 / 临时目录）：${messageOf(error)}`
      result.summary = `${result.summary}；${result.cleanupWarning}`
    }
    result.elapsedMs = Math.max(0, now() - startedAt)
    if (!result.summary) result.summary = result.ok ? '做完了' : '没做成（没有更多原因）'
  }

  return result
}
