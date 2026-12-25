/**
 * cookie 仓库的**自愈**（0.15.7）：当"这次启动没带调试口"时，除了如实说明，
 * 还要把**误导性的残留**清掉，并把修法**推到界面上**。
 *
 * 由来（2026-11-21 真机）：使用者手动双击图标启动 DSH（命令行没有 `--remote-debugging-port`），
 * 而 `<DSH_HOME>/webview/cdp-port.txt` 还留着昨天的 58313 → `readCdpPort()` 读到"端口在但连不上"
 * → 整条持久链路静默失效，界面上一点提示都没有。三个后果逐一处理：
 *
 *   1. **过期端口文件会一直误导**（下次启动还是先试它）→ 改名成 `cdp-port.txt.stale-<时间戳>`，
 *      不删（那是排查证据，删了下次就说不清"当时到底读到了什么"）。
 *   2. **没有人会去翻日志** → 往客户端状态行推一条 notice，直接写"以带调试口的参数重启 DSH 一次"。
 *   3. **不能每 60 秒吼一次** → 每进程最多推一条（模块级 `notified`）。
 */
import { readFile, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { CDP_PORT_FILE } from './cdp-port.js'
import { pushNotice } from './login.js'

/** 每进程只提醒一次（60 秒一拍，否则状态行会被刷屏）。 */
let notified = false

/** 只给测试用：把"已提醒过"复位。 */
export function resetSelfHeal() { notified = false }

/**
 * 端口文件存在但用不了时，把它挪成 `.stale-<时间戳>`。
 *
 * @param {{dshHome:string, logger?:object}} input
 * @returns {Promise<{moved:boolean, from:string, to:string, reason:string}>}
 *   **永远不抛**：挪不动也只是一条结论。
 */
export async function quarantineStalePortFile(input) {
  const from = join(input.dshHome, CDP_PORT_FILE)
  const to = `${from}.stale-${new Date().toISOString().replace(/[:.]/g, '-')}`
  try {
    const info = await stat(from)
    if (!info.isFile()) return { moved: false, from, to: '', reason: '端口文件不是普通文件，没动' }
  } catch (error) {
    if (error?.code === 'ENOENT') return { moved: false, from, to: '', reason: '没有端口文件（这次启动确实没带调试口）' }
    return { moved: false, from, to: '', reason: `端口文件看不到（${error?.code ?? 'unknown'}）` }
  }
  try {
    // 先读一眼内容：将来排查"当时到底读到什么"要用
    const content = await readFile(from, 'utf8').catch(() => '')
    await rename(from, to)
    input.logger?.warn?.(`webview: 端口文件里的 ${content.trim() || '(空)'} 连不上，已挪到 ${to}`)
    return { moved: true, from, to, reason: `端口文件内容是 ${content.trim() || '(空)'}，但那个口连不上，已挪到 ${to}` }
  } catch (error) {
    return { moved: false, from, to: '', reason: `挪不动端口文件：${error?.message ?? error}` }
  }
}

/**
 * "这次启动没带调试口"的完整处置：挪走过期端口文件（只做一次）+ 往状态行推一条修法。
 *
 * @param {{hub?:object, dshHome:string, reason:string, logger?:object}} input
 * @returns {Promise<{quarantined:object|null, notified:boolean}>}
 */
export async function healNoDebugPort(input) {
  let quarantined = null
  if (input.quarantined !== true) {
    quarantined = await quarantineStalePortFile({ dshHome: input.dshHome, logger: input.logger })
  }
  let sent = false
  if (notified !== true) {
    notified = true
    const why = String(input.reason ?? '').slice(0, 160)
    sent = await pushNotice(
      input.hub,
      `cookie 持久这次用不了：DSH 启动时没带调试口（${why}）。`
        + '从「重启」重启一次就能恢复（会自动挑一个随机调试端口）；'
        + '手动启动请用桌面快捷方式「启动 DSH（带调试口）」。',
      'error',
    ).then(() => true).catch(() => false)
  }
  return { quarantined, notified: sent }
}
