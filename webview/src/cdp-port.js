/**
 * 找"DSH 自己的调试口"。
 *
 * 背景（2026-11-19 真机验证过）：给 DSH 的启动命令行加 `--remote-debugging-port=<port>`，
 * 就能在 `http://127.0.0.1:<port>/json/list` 里看到「网站」页签那个 `type=webview` 的目标，
 * 于是能 `Network.getAllCookies` 读到**含 httpOnly** 的 cookie、也能 `Network.setCookie` 写回——
 * 这是"面板内做到浏览器级登录持久"的唯一入口（页面 JS 永远看不到 httpOnly）。
 *
 * 端口每次启动随机，由启动侧（restart-button 的重启补丁 / tools/start-dsh-debug.cmd）写进
 * `<DSH_HOME>/webview/cdp-port.txt`，这里只负责读与验活，**绝不自己拉起任何进程**。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome } from './home.js'

/** 端口文件的固定位置（相对 DSH_HOME）。 */
export const CDP_PORT_FILE = join('webview', 'cdp-port.txt')

/** 探测端点用的超时：本机 loopback，3 秒已经非常宽。 */
const PROBE_TIMEOUT_MS = 3000

/**
 * @param {string} [dshHome]
 * @returns {Promise<{port:number|null, file:string, reason:string}>}
 *   `port` 为 null 时 `reason` 说明卡在哪（文件没有 / 内容不是端口 / 端口在但连不上）。
 */
export async function readCdpPort(dshHome = resolveDshHome()) {
  const file = join(dshHome, CDP_PORT_FILE)
  let raw = ''
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    const code = error?.code ?? ''
    return { port: null, file, reason: code === 'ENOENT' ? '没有端口文件（这次启动没带调试口，多半不是从"带调试口"的方式启动的）' : `端口文件读不出来：${error?.message ?? error}` }
  }
  const text = String(raw).trim()
  const port = Number(text)
  if (!/^\d+$/.test(text) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { port: null, file, reason: `端口文件内容不是合法端口：${JSON.stringify(text.slice(0, 40))}` }
  }
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    if (!response.ok) return { port: null, file, reason: `端口 ${port} 有响应但不是调试口（HTTP ${response.status}）` }
    const body = await response.json()
    return { port, file, reason: `已连上 ${String(body?.Browser ?? '未知浏览器')}（端口 ${port}）` }
  } catch (error) {
    return { port: null, file, reason: `端口 ${port} 连不上（DSH 可能不是带调试口启动的）：${error?.message ?? error}` }
  }
}
