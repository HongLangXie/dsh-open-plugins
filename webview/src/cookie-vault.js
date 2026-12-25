/**
 * cookie 仓库（0.15.0）：把「网站」页签那个 webview 的**全部** cookie（含 httpOnly）导出到磁盘，
 * 并在启动 / 打开站点时写回——"面板内浏览器级登录持久"因此不再受"页面 JS 看不见 httpOnly"的限制。
 *
 * 为什么需要它：0.8.0 的 `session-snapshot.js` 用页面脚本抓 `document.cookie`，而 **httpOnly 的
 * cookie 页面永远读不到**（OA 的 `JSESSIONID` 就是 httpOnly，真机实测）。这条路唯一的入口是
 * **DSH 自己的调试口**（`--remote-debugging-port=<port>`，2026-11-19 真机验过）：`/json/list` 有
 * `type:"webview"` 目标 → `Target.attachToTarget {flatten:true}` 拿 sessionId → 带 sessionId 的
 * `Network.getAllCookies` 返回**含 httpOnly** 的全部 cookie → `Network.setCookie` 回 `{success:true}`。
 *
 * 三条硬约定：
 *   1. **cookie 值绝不出现在日志 / 返回值 / 对话里**：日志只报条数与域名，返回值里没有 `value` 字段；
 *      唯一允许出现值的地方是 `<DSH_HOME>/webview/cookies.json`（本机文件）。
 *   2. **有界**：总数 ≤ 3000、单值 ≤ 16 KB（超了丢弃并计数）、单次导出 30 秒；坏文件留 `.bak`；原子写。
 *   3. **优雅失败**：调试口不可用 / 没有目标时返回 `reason`，不抛、不影响别的功能。
 *
 * 端口发现：`cdp-port.txt`（`cdp-port.js` 的规矩）→ 环境变量 → 本机候选端口；**每个候选都必须自证是
 * DSH**，绝不把 cookie 写进使用者日常那个浏览器。这一层不进 `cdp-port.js`（那个文件归别的改动方）。
 * 自带极简 CDP 客户端：**不 import `cdp-browser.js`**（那边也在被改），只依赖协议本身。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { readCdpPort } from './cdp-port.js'
import { probeLogin, probeLoginPageWith } from './cookie-vault-login.js'
import {
  cookieExpired,
  cookieKey,
  cookiesForHost,
  domainMatches,
  hostOfUrl,
  mergeExport,
  pickCookie,
  unifyVault,
} from './cookie-vault-jar.js'
import { installNavHooks } from './cookie-vault-nav.js'
import { exportCookies, installSyncHooks, restoreCookies } from './cookie-vault-sync.js'
import { runStartupRestore as runStartupRestoreWith, runTick as runCookieVaultTick } from './cookie-vault-timing.js'
import { resolveDshHome } from './home.js'
import { readSettings } from './settings.js'
import { LIBRARY_DIR } from './store.js'

/** `<DSH_HOME>/webview/cookies.json`（与 library / sessions 同目录）。 */
export const COOKIE_VAULT_FILE = 'cookies.json'
export const MAX_COOKIES = 3000
export const MAX_VALUE_BYTES = 16 * 1024
export const EXPORT_TIMEOUT_MS = 30_000
export const DEFAULT_EXPORT_INTERVAL_MS = 60_000
export const DEFAULT_FIRST_RESTORE_DELAY_MS = 20_000
/** 写回之后隔多久判"页面仍是登录页"（给页面一点时间用刚写回的 cookie 自我登录）。 */
const RESTORE_SETTLE_MS = 6_000
const PROBE_TIMEOUT_MS = 2_500
const SEND_TIMEOUT_MS = 10_000
/** 候选端口：启动脚本给的是随机端口，所以不能只写死 9222。 */
const CANDIDATE_PORTS = Object.freeze([9222, 9223, 9224, 9225, 9226, 9227, 9228, 9229])

export function cookieVaultFile(dshHome = resolveDshHome()) {
  return path.join(dshHome, LIBRARY_DIR, COOKIE_VAULT_FILE)
}

function asText(value) { return typeof value === 'string' ? value.trim() : '' }
function noop() { /* 收尾 / 清理时失败了也没什么可做的 */ }
// 注意：这个 `sleep` **不 unref**——它被 `await` 在"启动写回 → 判断登录页"这条链上，
// unref 掉之后一旦没有别的东西把事件循环撑住，这个 await 就永远不回来（挂住的是整条链）。
// 定时器（60 秒节拍 / 启动写回）才该 unref：它们不该让宿主进程退不掉。
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms) }) }
function unref(timer) { if (typeof timer?.unref === 'function') timer.unref(); return timer }

/** 运行时状态：**只有计数与时间，绝无值**。一个进程只跑一个导出器。 */
const runtime = {
  enabled: false, running: false, stoppedReason: '',
  port: null, portSource: '', lastExportAt: '', lastRestoreAt: '', reason: '还没跑过',
  timer: null, startupTimer: null, restoreInFlight: false,
  // 0.16.1：每次 install / reset 自增。旧实例 dispose 时那次异步导出完成之后，只有 generation 没变才许 reset——
  // 否则 HMR 重装之后旧 dispose 的 `.then(resetCookieVault)` 会把新实例的 enabled 抹成 false（真机踩到）。
  generation: 0,
  counts: { targets: 0, cookies: 0, httpOnly: 0, dropped: 0, written: 0, skipped: 0, failed: 0 },
}

/** 观测快照（诊断用；同步、永远不抛）。 */
export function cookieVaultStatus() {
  return {
    enabled: runtime.enabled, running: runtime.running, stopped: runtime.stoppedReason,
    port: runtime.port, portSource: runtime.portSource,
    lastExportAt: runtime.lastExportAt, lastRestoreAt: runtime.lastRestoreAt,
    counts: { ...runtime.counts }, reason: runtime.reason,
  }
}

/** 插件卸载 / 禁用时把本进程算过的结论丢掉（`set_bundle` off → on 之后不该带着旧结论）。 */
export function resetCookieVault() {
  runtime.generation += 1
  runtime.enabled = false
  runtime.running = false
  runtime.stoppedReason = ''
  runtime.port = null
  runtime.portSource = ''
  runtime.lastExportAt = ''
  runtime.lastRestoreAt = ''
  runtime.reason = '还没跑过'
  runtime.counts = { targets: 0, cookies: 0, httpOnly: 0, dropped: 0, written: 0, skipped: 0, failed: 0 }
}

// ---------------------------------------------------------------------------------------------
// 极简 CDP 客户端
// ---------------------------------------------------------------------------------------------

class CdpLink {
  constructor(url) { this.url = url; this.ws = null; this.nextId = 0; this.pending = new Map() }

  async connect(timeoutMs = PROBE_TIMEOUT_MS * 2) {
    const ws = new WebSocket(this.url)
    this.ws = ws
    await new Promise(function (resolve, reject) {
      const timer = unref(setTimeout(function () { reject(new Error(`连调试口 ${timeoutMs}ms 没 open`)) }, timeoutMs))
      ws.addEventListener('open', function () { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', function (event) {
        clearTimeout(timer)
        reject(new Error(`调试口 WebSocket 连不上：${event?.message ?? event?.error?.message ?? '被拒绝'}`))
      }, { once: true })
    })
    const self = this
    ws.addEventListener('message', function (event) {
      let message = null
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (!message || message.id === undefined) return
      const waiter = self.pending.get(message.id)
      if (waiter === undefined) return
      self.pending.delete(message.id)
      clearTimeout(waiter.timer)
      if (message.error) waiter.reject(new Error(`${waiter.method} 被拒：${message.error.message}（code ${message.error.code}）`))
      else waiter.resolve(message.result ?? {})
    })
    ws.addEventListener('close', function () {
      for (const [, waiter] of self.pending) { clearTimeout(waiter.timer); waiter.reject(new Error('调试口连接已关闭')) }
      self.pending.clear()
    })
    return this
  }

  send(method, params = {}, timeoutMs = SEND_TIMEOUT_MS, sessionId) {
    if (this.ws === null || this.ws.readyState !== 1) return Promise.reject(new Error(`调试口没连上，发不了 ${method}`))
    const id = ++this.nextId
    const self = this
    const envelope = { id, method, params }
    if (sessionId) envelope.sessionId = sessionId
    return new Promise(function (resolve, reject) {
      const timer = unref(setTimeout(function () {
        self.pending.delete(id)
        reject(new Error(`${method} 等 ${timeoutMs}ms 没有回复`))
      }, timeoutMs))
      self.pending.set(id, { resolve, reject, timer, method })
      try { self.ws.send(JSON.stringify(envelope)) } catch (error) { clearTimeout(timer); self.pending.delete(id); reject(error) }
    })
  }

  close() { const ws = this.ws; this.ws = null; try { ws?.close() } catch { /* 已经关了 */ } }
}

async function fetchJson(url, timeoutMs = PROBE_TIMEOUT_MS) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.json()
}

/**
 * 这个端口上跑的是不是**我们这台 DSH**。
 *
 * 判据取自 `/json/version` 的 `User-Agent`（真机实测值：`… @deepseek-ai/dsh-desktop/0.2.2-rc.1
 * Chrome/152 Electron/44.7.0 …`）。**注意字段名是带连字符的 `User-Agent`**——写成 `UserAgent`
 * 永远读到 undefined，那样这条自证会一路静默失败（本文件第一版就踩了这个坑，实测才抓到）。
 */
async function isDshEndpoint(port) {
  try {
    const version = await fetchJson(`http://127.0.0.1:${port}/json/version`)
    const agent = String(version?.['User-Agent'] ?? version?.UserAgent ?? '')
    const browser = String(version?.Browser ?? '')
    return /dsh-desktop|deepseek/i.test(agent) || /dsh-desktop|deepseek/i.test(browser)
  } catch { return false }
}

/**
 * 找调试口：端口文件 → 环境变量 → 候选端口（**每个都要自证是 DSH**）。
 * @returns {Promise<{port:number|null, source:string, reason:string}>}
 */
export async function findDebugPort(input = {}) {
  const dshHome = input.dshHome ?? resolveDshHome()
  // 上一次成功的端口还活着就不重扫（60 秒一拍，别每拍试 8 个口）
  if (runtime.port !== null && await isDshEndpoint(runtime.port)) {
    return { port: runtime.port, source: runtime.portSource || '上次成功的端口', reason: `已连上端口 ${runtime.port}` }
  }
  const fromFile = await readCdpPort(dshHome)
  if (fromFile.port !== null) {
    if (await isDshEndpoint(fromFile.port)) return { port: fromFile.port, source: '端口文件', reason: fromFile.reason }
    return { port: null, source: '端口文件', reason: `端口文件写着 ${fromFile.port}，但那个口不是 DSH 的调试口（User-Agent 里没有 dsh-desktop）` }
  }
  const typed = asText(process.env.DSH_CDP_PORT) || asText(process.env.DSH_WEBVIEW_CDP_PORT)
  const fromEnv = Number(typed)
  if (typed !== '' && Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv < 65536) {
    if (await isDshEndpoint(fromEnv)) return { port: fromEnv, source: '环境变量', reason: `环境变量指向端口 ${fromEnv}` }
    return { port: null, source: '环境变量', reason: `环境变量写着 ${fromEnv}，但那个口不是 DSH 的调试口` }
  }
  for (const port of CANDIDATE_PORTS) {
    if (await isDshEndpoint(port)) return { port, source: '候选端口', reason: `候选端口里找到 DSH 调试口 ${port}` }
  }
  return { port: null, source: '没有可用端口', reason: `${fromFile.reason}；候选端口 ${CANDIDATE_PORTS.join(' / ')} 都不是 DSH 调试口——DSH 没带 --remote-debugging-port 启动` }
}

/** 当前的 webview 目标（空数组 = 「网站」页签还没打开过页面）。 */
async function listWebviewTargets(port) {
  const list = await fetchJson(`http://127.0.0.1:${port}/json/list`)
  return (Array.isArray(list) ? list : []).filter(function (item) { return item && item.type === 'webview' && typeof item.id === 'string' })
}

/**
 * 对每个 webview 目标挂一个 session 轮流跑 `run`。一个目标失败不影响其它目标（失败进 `failures`，不抛）。
 * @param {{port:number, targets:object[], run:Function, deadline:number}} input
 */
async function forEachTarget(input) {
  const failures = []
  const version = await fetchJson(`http://127.0.0.1:${input.port}/json/version`)
  const wsUrl = String(version?.webSocketDebuggerUrl ?? '')
  if (!wsUrl) throw new Error('调试口没有 webSocketDebuggerUrl')
  const cdp = await new CdpLink(wsUrl).connect(Math.max(1_000, Math.min(SEND_TIMEOUT_MS, input.deadline - Date.now())))
  try {
    for (const target of input.targets) {
      if (Date.now() > input.deadline) { failures.push({ targetId: target.id, reason: `超过本次 ${EXPORT_TIMEOUT_MS}ms 上限` }); continue }
      try {
        const budget = Math.max(1_000, input.deadline - Date.now())
        const attached = await cdp.send('Target.attachToTarget', { targetId: target.id, flatten: true }, Math.min(SEND_TIMEOUT_MS, budget))
        const sessionId = String(attached?.sessionId ?? '')
        if (!sessionId) throw new Error('attachToTarget 没有返回 sessionId')
        await input.run({ targetId: target.id, sessionId, cdp, url: String(target.url ?? ''), deadline: input.deadline })
      } catch (error) {
        failures.push({ targetId: target.id, reason: String(error?.message ?? error).slice(0, 200) })
      }
    }
  } finally { cdp.close() }
  return failures
}

// ---------------------------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------------------------

/** 坏文件先留个底（与 `store.js` 同一口径）；备份失败不影响主流程。 */
async function backupBroken(file, reason) {
  try {
    const target = `${file}.bak`
    await writeFile(target, `${JSON.stringify({ reason, at: new Date().toISOString() })}\n`, 'utf8')
    return target
  } catch { return '' }
}

/**
 * 读账本。**永远不抛**：文件不存在 → 空；坏 JSON → 先留 `.bak` 再当空。
 * @returns {Promise<{targets:object[], savedAt:string, file:string, reason:string}>}
 */
export async function readCookieVault(input = {}) {
  const file = cookieVaultFile(input.dshHome ?? resolveDshHome())
  let raw = ''
  try { raw = await readFile(file, 'utf8') } catch (error) {
    if (error?.code === 'ENOENT') return { targets: [], savedAt: '', file, reason: '' }
    return { targets: [], savedAt: '', file, reason: `读不出来（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }
  let parsed = null
  try { parsed = JSON.parse(raw) } catch (error) {
    const backup = await backupBroken(file, `不是合法 JSON：${error?.message ?? error}`)
    return { targets: [], savedAt: '', file, reason: `不是合法 JSON${backup ? `（已留底 ${backup}）` : '（留底失败）'}` }
  }
  const list = Array.isArray(parsed?.targets) ? parsed.targets : []
  const targets = list.filter(function (item) { return item && typeof item === 'object' && Array.isArray(item.cookies) })
  // 0.16.1：账本统一成**一罐**（新账本 cookies[]；旧账本 targets[].cookies 读时合并，不迁移文件）
  const cookies = unifyVault(parsed)
  return {
    targets, cookies, savedAt: asText(parsed?.savedAt), file,
    reason: targets.length === list.length ? '' : 'targets 里有形状不对的条目（已忽略）',
  }
}

/** 原子写：临时文件 + rename（同目录）。 */
async function writeVault(file, payload) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

/**
 * 导出一次：调试口 → 每个 webview 目标 → `Network.getAllCookies` → 合并 → 原子写盘。
 * 返回值**没有任何 cookie 值**（只有条数、域名、httpOnly 条数、文件与丢弃明细）。
 */

// ---------------------------------------------------------------------------------------------
// 页面判据 / 时机
// ---------------------------------------------------------------------------------------------

/** 当前 webview 页面上有没有**可见密码框**（"还是登录页"的唯一判据，与 0.12.x 口径一致）。
 *  实现在 `cookie-vault-login.js`（本文件顶到 600 行上限，只在这里注入依赖）。 */
export function probeLoginPage(input = {}) {
  return probeLoginPageWith({
    dshHome: input.dshHome ?? resolveDshHome(),
    findPort: function () { return findDebugPort({ dshHome: input.dshHome ?? resolveDshHome() }) },
    listTargets: listWebviewTargets,
    forEachTarget,
    exportTimeoutMs: EXPORT_TIMEOUT_MS,
    sendTimeoutMs: SEND_TIMEOUT_MS,
  })
}

installSyncHooks({ runtime, findDebugPort, listWebviewTargets, forEachTarget, probeLogin, readCookieVault, writeVault, cookieVaultFile, MAX_COOKIES, MAX_VALUE_BYTES, EXPORT_TIMEOUT_MS, SEND_TIMEOUT_MS, asText, noop })
export { exportCookies, restoreCookies }
export { domainMatches }

function hostOf(url) { return hostOfUrl(url) }

/** 导航前写回 / 导航后导出都在 `cookie-vault-nav.js`（本文件顶在 600 行上限）；这里注入依赖。 */
installNavHooks({
  enabled: function () { return runtime.enabled === true },
  findPort: function () { return findDebugPort({ dshHome: resolveDshHome() }) },
  listTargets: listWebviewTargets,
  forEachTarget,
  readVault: function () { return readCookieVault({ dshHome: resolveDshHome() }) },
  hostOf,
  domainMatches,
  sendTimeoutMs: SEND_TIMEOUT_MS,
  exportTimeoutMs: EXPORT_TIMEOUT_MS,
  exportCookies: function (options) { return exportCookies({ dshHome: resolveDshHome(), logger: options?.logger }) },
  markRestored: function (written, failed) {
    runtime.lastRestoreAt = new Date().toISOString()
    runtime.counts = { ...runtime.counts, written, failed: failed ?? 0 }
  },
  setReason: function (reason) { runtime.reason = reason },
})

// 对外仍从本文件导出（调用方只认这几个名字）
export { exportAfterNavigation, restoreCookiesBeforeNavigate } from './cookie-vault-nav.js'

/**
 * 启动 cookie 仓库：读设置 → （开关打开时）60 秒一拍导出 + 启动 20 秒写回一次。
 * 写回 + 6 秒后若页面**仍是登录页**，就把当前 cookie 再导出一次（需求点明的那一步）。
 */
export async function installCookieVault(input) {
  const ctx = input?.ctx
  const hub = input?.hub
  const logger = ctx?.logger
  const dshHome = input?.dshHome ?? resolveDshHome()
  stopCookieVault('重新安装（先停旧的）')
  resetCookieVault()

  const read = await readSettings(dshHome, input?.config)
  if (read.reason) logger?.warn?.(`webview: 读设置有问题（${read.reason}）`)
  runtime.enabled = read.settings.cookieVault === true
  if (runtime.enabled !== true) {
    runtime.reason = 'cookie 仓库已关（cookieVault === false）'
    runtime.stoppedReason = runtime.reason
    logger?.info?.('webview: cookie 仓库已关（cookieVault === false）：不导出也不写回')
    return { started: false, enabled: false, port: null, reason: runtime.reason }
  }

  const found = await findDebugPort({ dshHome })
  runtime.port = found.port
  runtime.portSource = found.source
  if (found.port === null) {
    // **优雅失败**：定时器照常挂上（端口以后可能才出现），但先如实说清现在为什么不能用
    runtime.reason = `调试口不可用：${found.reason}`
    logger?.info?.(`webview: cookie 仓库暂时不可用（${found.reason}）；定时器照常挂着，调试口出现后自己就好`)
  } else {
    runtime.reason = `调试口 ${found.port}（${found.source}），每 ${Math.round(DEFAULT_EXPORT_INTERVAL_MS / 1000)} 秒导出一次`
    logger?.info?.(`webview: cookie 仓库已开，调试口 ${found.port}（${found.source}）`)
  }

  runtime.running = true
  runtime.stoppedReason = ''

  const firstDelay = Number.isFinite(input?.firstRestoreDelayMs) ? input.firstRestoreDelayMs : DEFAULT_FIRST_RESTORE_DELAY_MS
  runtime.startupTimer = unref(setTimeout(function () { void runStartupRestore({ hub, dshHome, logger }) }, Math.max(0, firstDelay)))

  const interval = Number.isFinite(input?.intervalMs) ? input.intervalMs : DEFAULT_EXPORT_INTERVAL_MS
  const tick = async function () {
    if (runtime.running !== true) return
    runtime.timer = unref(setTimeout(function () { void tick() }, Math.max(5_000, interval)))
    // 补写回 + 导出这段搬到了 `cookie-vault-timing.js`（本文件顶在 600 行上限）
    await runCookieVaultTick({
      runtime, hub, logger,
      deps: {
        restoreCookies: function () { return restoreCookies({ dshHome, logger }) },
        exportCookies: function () { return exportCookies({ dshHome, logger }) },
      },
    })
  }
  runtime.timer = unref(setTimeout(function () { void tick() }, Math.max(5_000, interval)))

  return { started: true, enabled: true, port: found.port, reason: runtime.reason }
}

/** 启动后那一次写回 + 写回后的判据（实现在 `cookie-vault-timing.js`）。 */
function runStartupRestore(input) {
  return runStartupRestoreWith({
    runtime,
    logger: input?.logger,
    deps: {
      restoreCookies: function () { return restoreCookies({ dshHome: input?.dshHome ?? resolveDshHome(), logger: input?.logger }) },
      probeLoginPage: function () { return probeLoginPage({ dshHome: input?.dshHome ?? resolveDshHome() }) },
      exportCookies: function () { return exportCookies({ dshHome: input?.dshHome ?? resolveDshHome(), logger: input?.logger }) },
      sleep,
    },
  })
}

/** 停掉定时器。**幂等**；`dispose` 用它（不阻塞卸载）。 */
export function stopCookieVault(reason = '插件卸载') {
  if (runtime.timer !== null) { clearTimeout(runtime.timer); runtime.timer = null }
  if (runtime.startupTimer !== null) { clearTimeout(runtime.startupTimer); runtime.startupTimer = null }
  const wasRunning = runtime.running
  runtime.running = false
  if (wasRunning) runtime.stoppedReason = String(reason ?? '')
  return { stopped: wasRunning, reason: runtime.stoppedReason }
}

/**
 * 卸载 / 禁用时**尽力**导出一次，并**同步立刻返回**（`ctx.effect` 的清理不该拖住宿主卸载）。
 *
 * @returns {() => void} 收尾函数
 */
export function exportOnDispose(input = {}) {
  return function () {
    const enabled = runtime.enabled
    const generation = runtime.generation
    stopCookieVault('插件卸载 / 禁用')
    if (enabled !== true) { resetCookieVault(); return }
    void exportCookies({ dshHome: input.dshHome, logger: input.logger }).catch(noop).then(function () {
      if (runtime.generation === generation) resetCookieVault()
    })
  }
}
