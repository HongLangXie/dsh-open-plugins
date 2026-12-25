/**
 * 命令的**入队 → 等结果 → 翻译成结论**这一段（宿主半边）。
 *
 * 为什么单独一个文件：10 个 `page_*` 工具只在"命令名 / 参数 / 怎么念结果"上不同，
 * 入队与超时判定必须**只有一份**——否则迟早出现"某个工具的 30 秒写成 3 秒"这种事。
 *
 * 超时**绝不假装成功**：客户端一声不响时要说清卡在哪一环（客户端没来轮询 /
 * 命令没被领走 / 领走了没回话），这三种情形的排查方向完全不同。
 */

import { buildPageScript } from './page-scripts.js'

const WAIT_MS = 30_000

/** 默认等待上限（`page_open` 单独给 45 秒，因为要等整页加载）。 */
export const DEFAULT_WAIT_MS = WAIT_MS

/** undefined 会让宿主判"不是无损 JSON"；边界上统一抹一遍。 */
export function jsonSafe(value) {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return String(value)
  }
}

/** 客户端回话之前，先把"为什么没回"的几种情形分开说（每种对应不同的排查方向）。 */
export function describeSilence(hub, command, outcome) {
  const snap = hub.snapshot()
  if (snap.client.polls === 0) {
    return '客户端半边一次都没来轮询：`client.js` 多半没被加载（插件没生效 / 页面没重载 / 客户端半边加载失败）'
  }
  const stillQueued = snap.pendingCommands.find((entry) => entry.id === command.id)
  if (stillQueued !== undefined) {
    return `客户端在轮询（${snap.client.polls} 次），但这条命令一直没被领走（当前挂起的长轮询 ${snap.heldPolls} 个；0 个说明客户端的轮询循环已经停了）`
  }
  return `命令已被客户端领走，但 ${Math.round(outcome.waitedMs / 1000)} 秒内没有回话（多半卡在 loadURL / 页面脚本 / executeJavaScript）`
}

/**
 * 入队一条命令并等客户端回话。
 *
 * @param {object} hub `createProbeHub()` 造的状态机
 * @param {string} cmd 命令名（与 `client.js` 的 `PAGE` / `runCommand` 逐字一致）
 * @param {object} args 命令参数
 * @param {number} [waitMs] 等待上限
 * @returns {Promise<{failed:boolean, summary:string, command:object, waitedMs:number, value?:object, error?:string}>}
 */
export async function runPageCommand(hub, cmd, args, waitMs = WAIT_MS) {
  // 脚本在这里拼好随命令下发：客户端半边只执行，页面语义留在宿主侧（见 src/page-scripts.js）
  const command = hub.enqueue(cmd, args, buildPageScript(cmd, args))
  const outcome = await hub.waitFor(command.id, waitMs)

  if (outcome.timedOut || outcome.report === null) {
    return {
      failed: true,
      command,
      waitedMs: outcome.waitedMs,
      summary: `客户端没来取命令（等了 ${Math.round(outcome.waitedMs / 1000)} 秒）：${describeSilence(hub, command, outcome)}`,
    }
  }

  const report = outcome.report
  if (report.ok !== true) {
    return {
      failed: true,
      command,
      waitedMs: outcome.waitedMs,
      error: report.error ?? null,
      summary: `客户端执行 ${cmd} 失败（${Math.round(outcome.waitedMs / 1000)} 秒）：${report.error ?? '（客户端没带错误原文）'}`,
    }
  }

  const value = report.value
  return {
    failed: false,
    command,
    waitedMs: outcome.waitedMs,
    value: value !== null && typeof value === 'object' ? value : {},
  }
}
