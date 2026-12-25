/**
 * shot/src/browser.mjs —— "找哪个浏览器、用什么参数起它、等它把调试口开出来"。
 *
 * 负责：
 *   - `findBrowser()`：在本机找出 Edge 或 Chrome 的可执行文件（可被 `SHOT_BROWSER` 覆盖）；
 *   - `browserArgs()`：拼一份 headless + 独立临时 profile 的命令行，**不碰使用者正在用的窗口**；
 *   - `waitForCdp()`：轮询 `/json/version`，直到调试口真的能应答。
 *
 * 边界：
 *   - 不 spawn 进程（capture.mjs 负责生命周期），不写文件、不删目录；
 *   - 顶层不读取 `process.env`、不 `existsSync`，一切都在函数被调用时才做 ——
 *     这样没有 Electron、没有真浏览器、没有 Edge 的单测也能 import 本文件。
 */

import { existsSync } from 'node:fs'

import { getJson } from './cdp.mjs'

/**
 * Windows 上的候选浏览器，**按优先级排**：Edge 先（这台机器上必有），Chrome 后。
 * 32/64 位两条路径都给，因为 Edge 的默认安装位置就是 `Program Files (x86)`。
 */
const WINDOWS_CANDIDATES = [
  { path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', name: 'Edge' },
  { path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe', name: 'Edge' },
  { path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', name: 'Chrome' },
  { path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', name: 'Chrome' },
]

/** 找不到浏览器时给人的下一步（必须是可执行的建议，不是"失败了"）。 */
const NOT_FOUND_REASON = '没找到可用的浏览器：请装 Edge 或 Chrome，或用 SHOT_BROWSER 指一个（例如 SHOT_BROWSER=C:\\path\\to\\msedge.exe）'

/**
 * 找出用来截图的那个浏览器。
 *
 * @param {Record<string, string | undefined>} [env] 默认 `process.env`；单测可传假环境
 * @returns {{ path: string, name: string } | { path: null, reason: string }}
 */
export function findBrowser(env = process.env) {
  const overridden = typeof env?.SHOT_BROWSER === 'string' ? env.SHOT_BROWSER.trim() : ''
  if (overridden) {
    // 显式指定就只认它：指错了要立刻报错，而不是悄悄回落到 Edge。
    if (existsSync(overridden)) return { path: overridden, name: 'SHOT_BROWSER' }
    return { path: null, reason: `SHOT_BROWSER 指向的文件不存在：${overridden}（请改成浏览器可执行文件的绝对路径）` }
  }

  if (process.platform !== 'win32') {
    return { path: null, reason: `这个插件目前只在 Windows 上找浏览器（当前平台 ${process.platform}）：请用 SHOT_BROWSER 指定 Chrome/Edge 的绝对路径` }
  }

  for (const candidate of WINDOWS_CANDIDATES) {
    if (existsSync(candidate.path)) return { path: candidate.path, name: candidate.name }
  }
  return { path: null, reason: NOT_FOUND_REASON }
}

/**
 * 拼一个 headless 浏览器的命令行。
 *
 * 几条是"别干扰使用者"的关键：
 *   - `--user-data-dir` 指到我们自己的临时目录：独立 profile，绝不会锁住他正在用的窗口；
 *   - `--headless=new` + `--disable-extensions`：没有可见窗口、也不加载他的扩展；
 *   - `--disable-background-networking` / `--disable-sync`：不联网做后台同步与账号检查。
 *
 * @param {{ port: number, profileDir: string, width: number, height: number }} input
 * @returns {string[]} 直接交给 spawn 的参数数组
 */
export function browserArgs({ port, profileDir, width, height }) {
  const w = Math.max(1, Math.round(Number(width) || 1440))
  const h = Math.max(1, Math.round(Number(height) || 900))
  return [
    '--headless=new',
    `--remote-debugging-port=${Math.round(Number(port) || 0)}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--hide-scrollbars',
    `--window-size=${w},${h}`,
    // 必须留一个开着的页：没有初始 target 时，某些版本不会建立浏览器级调试握手。
    'about:blank',
  ]
}

/** 睡一下（轮询间隔用；独立写出来，避免在每个循环里都造一次 Promise）。 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 等调试口起来。
 *
 * 浏览器的 `/json/version` 要过一会儿才应答（进程启动 + 端口 listen），
 * 所以这里轮询而不是只试一次；超时抛的错里带端口与实际等了多久。
 *
 * @param {number} port
 * @param {{ timeoutMs?: number, intervalMs?: number, getJsonImpl?: Function }} [options]
 * @returns {Promise<any>} `/json/version` 的响应对象
 */
export async function waitForCdp(port, { timeoutMs = 15000, intervalMs = 150, getJsonImpl = getJson } = {}) {
  const numericPort = Number(port)
  if (!Number.isInteger(numericPort) || numericPort <= 0) {
    throw new Error(`waitForCdp 需要一个有效端口，收到：${String(port)}`)
  }
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000
  const step = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 150
  const url = `http://127.0.0.1:${numericPort}/json/version`
  const startedAt = Date.now()
  let lastError = null

  for (;;) {
    const elapsed = Date.now() - startedAt
    const remaining = budget - elapsed
    if (remaining <= 0) break
    try {
      // 单次请求也别超过总预算：否则最后一次会挂到比 timeoutMs 更久。
      const version = await getJsonImpl(url, Math.max(200, Math.min(remaining, 3000)))
      if (version && typeof version === 'object') return version
      lastError = new Error('调试口返回的不是对象')
    } catch (error) {
      lastError = error
    }
    const afterTry = budget - (Date.now() - startedAt)
    if (afterTry <= 0) break
    await sleep(Math.min(step, afterTry))
  }

  throw new Error(
    `等 CDP 超时：端口 ${numericPort} 在 ${Date.now() - startedAt}ms 内没有应答 /json/version` +
      (lastError ? `；最后一次错误：${lastError instanceof Error ? lastError.message : String(lastError)}` : ''),
  )
}
