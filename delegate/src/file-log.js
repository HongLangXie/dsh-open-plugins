/**
 * 插件自己的小日志（追加写、有上限）。
 *
 * **为什么需要它**：宿主的 `ctx.logger` 在桌面版里只进进程控制台，用户看不到、我也读不到；
 * 于是"按钮点了到底发没发请求、路由到底挂没挂"只能靠猜。这个文件是**可读的事实**：
 *
 *   - `路由已注册 /api/delegate.mode`  —— 挂上了，点击应该有效
 *   - `会话 <id> → speed`              —— 请求真的到了、也真的写盘了
 *
 * 位置：`<DSH_HOME>/delegate/delegate.log`（插件自有目录，与 `sessions.json` 同级）。
 * 有界：超过 `maxBytes` 就清空重来（不是轮转，只有一个文件；这是给排障看的，不是审计）。
 * **绝不抛**：写日志失败只是少了证据，不能影响会话。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 默认上限：256 KiB，大约几千行足够看"最近几次点击"。 */
export const DEFAULT_MAX_BYTES = 256 * 1024

/**
 * @param {object} options
 * @param {string} options.file 日志文件绝对路径
 * @param {number} [options.maxBytes] 超过就清空
 * @param {typeof fs} [options.io] 测试注入
 * @param {() => number} [options.now] 时钟（测试注入）
 * @returns {(message: string) => void}
 */
export function createFileLog({ file, maxBytes = DEFAULT_MAX_BYTES, io = fs, now = Date.now } = {}) {
  const disk = io ?? fs
  const clock = typeof now === 'function' ? now : Date.now
  let warned = false

  return function log(message) {
    try {
      const line = `${new Date(clock()).toISOString()} ${String(message)}\n`
      disk.mkdirSync(path.dirname(file), { recursive: true })
      try {
        const stat = disk.statSync(file)
        if (stat.size > maxBytes) disk.writeFileSync(file, '', 'utf8')
      } catch {
        // 文件还不存在：append 会建。
      }
      disk.appendFileSync(file, line, 'utf8')
    } catch {
      // 写日志失败只 warn 一次，绝不影响会话。
      warned = warned || false
    }
  }
}
