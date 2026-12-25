/**
 * `page_cookie_vault`（0.15.5）：cookie 仓库的**状态与修复提示**。纯宿主命令，浏览器没连上也能用。
 *
 * 为什么需要它：cookie 持久**只在 DSH 带调试口启动时**才可能（`--remote-debugging-port`）。
 * 而使用者双击图标正常启动时**没有**那个参数——后台会安静地什么都不做，界面上也看不出来。
 * 真机踩过：2026-11-21 13:00 手动启动 → 端口文件还留着昨天的 58313 → 连不上 → 全链路静默失效。
 * 所以给一条能问"现在到底行不行、不行该怎么办"的工具。
 */
import { jsonSafe } from './runner.js'
import { cookieVaultFile, cookieVaultStatus } from './cookie-vault.js'

/** 一句话说清"为什么现在不能持久"。 */
export function verdictFor(status) {
  // 先分辨"还没跑过"与"被设置关掉"：两者的 `enabled` 都是 false，但含义完全相反
  if (status.running !== true && String(status.reason ?? '') === '还没跑过') {
    return 'cookie 仓库还没开始跑（插件刚启动，或这个进程里没装上）。'
      + '持续这样说明插件没初始化成功，看日志里 "cookie 仓库" 那一行。'
  }
  if (status.enabled !== true) return 'cookie 仓库已关（设置项 cookieVault=false）：不导出也不写回'
  if (status.port === null) {
    return '这次启动**没带调试口**，cookie 持久用不了。'
      + '让它恢复：以 --remote-debugging-port 参数重启 DSH 一次即可——重启会自动挑一个随机调试端口；'
      + '或者用桌面上的「启动 DSH（带调试口）」快捷方式手动启动。'
  }
  const counts = status.counts ?? {}
  const last = status.lastRestoreAt ? `最近写回 ${status.lastRestoreAt}` : '还没写过回'
  return `调试口 ${status.port}（${status.portSource}）；已导出 ${counts.cookies ?? 0} 条（httpOnly ${counts.httpOnly ?? 0}）、`
    + `${last}；${status.reason || '就绪'}`
}

export const COOKIE_VAULT_TOOL = {
  name: 'page_cookie_vault',
  description: '看 cookie 仓库（面板内的浏览器级登录持久）现在到底行不行：调试口端口、上次导出 / 写回、'
    + '条数与 httpOnly 数，以及"这次启动没带调试口"这类问题该怎么办。**只读，纯宿主命令**，浏览器没连上也能用。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  // 宿主从 0.2.x 起要求每个工具声明 output（schema + render）：缺了整条 entry 会
  // `fiberPhase: failed`，工具不出现，而插件其余部分照常——2026-11-26 真机就是这么发现的。
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        summary: { type: 'string' },
        usable: { type: 'boolean' },
      },
      required: ['ok', 'summary', 'usable'],
    },
    render(_args, value) {
      return [{ type: 'text', text: value?.summary ?? 'cookie 仓库状态未知' }]
    },
  },
  async run() {
    const status = cookieVaultStatus()
    const line = verdictFor(status)
    return {
      ok: true,
      summary: line,
      usable: status.port !== null && status.enabled === true,
      text: line,
      details: jsonSafe({ ...status, file: cookieVaultFile(), usable: status.port !== null && status.enabled === true }),
    }
  },
}
