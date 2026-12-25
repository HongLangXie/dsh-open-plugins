/**
 * 按会话把 `web_search` / `web_fetch` 从模型视图里藏起来（或放回去）。
 *
 * 两条硬约束，都来自宿主源码：
 *   1. `tools.restrict()` **只能在 agent 作用域里调**（全局调用直接抛错）——
 *      所以要拿 `agent.ctx.tools`，不是 `ctx.tools`；
 *   2. `agent/created` 是**串行**事件，注入的 Fiber 必须 await，否则第一次请求组装可能
 *      抢在限制生效之前（结果是"刚开的会话仍然能联网一次"）。
 *
 * 另外装一道 `guard()`：restrict 已经把工具藏掉了，但如果某个步骤的 toolSet 是在
 * 关掉之前就解析好的，模型仍可能发出一次调用——guard 在调用点兜底，返回的理由对模型可见。
 */

import { WEB_TOOLS } from './state.js'

/**
 * 给某个 agent 装上/卸掉"禁止联网"。
 *
 * @param {object} agent 活着的 Agent（有 `id` 与 `ctx`）。
 * @param {boolean} allow 是否允许联网。
 * @param {{ installed: Map<string, () => void>, log?: (message: string) => void }} bookkeeping
 *   `installed` 记着"这个会话当前装着的撤销函数"，保证开/关多次不会叠加。
 * @returns {'applied' | 'lifted' | 'noop' | 'unavailable'}
 */
export function applyRestriction(agent, allow, { installed, log } = { installed: new Map() }) {
  const sessionId = typeof agent?.id === 'string' ? agent.id : ''
  if (sessionId === '') return 'unavailable'
  const agentTools = agent?.ctx?.tools
  if (agentTools === undefined || typeof agentTools.restrict !== 'function') return 'unavailable'

  const existing = installed.get(sessionId)
  if (allow === true) {
    if (existing === undefined) return 'noop'
    installed.delete(sessionId)
    try {
      existing()
      return 'lifted'
    } catch (error) {
      log?.(`解除限制失败：${String(error?.message ?? error)}`)
      return 'unavailable'
    }
  }

  if (existing !== undefined) return 'noop'
  try {
    const disposeRestrict = agentTools.restrict({ deny: WEB_TOOLS })
    const disposeGuard = typeof agentTools.guard === 'function'
      ? agentTools.guard((execution) => (
        WEB_TOOLS.includes(execution?.name)
          ? '联网搜索在本会话已关闭（输入框左侧的「联网」开关）；需要联网时请让使用者重新打开'
          : undefined
      ))
      : undefined
    installed.set(sessionId, () => {
      try {
        disposeRestrict()
      } finally {
        if (typeof disposeGuard === 'function') disposeGuard()
      }
    })
    return 'applied'
  } catch (error) {
    log?.(`装限制失败：${String(error?.message ?? error)}`)
    return 'unavailable'
  }
}

/**
 * 把所有活着的 agent 对齐到账本的当前状态（启动、切换、插件重载后都跑一次）。
 *
 * @param {Array<object>} agents 活着的 agent 列表。
 * @param {(sessionId: string) => boolean} enabled 账本查询。
 * @param {{ installed: Map<string, () => void>, log?: (message: string) => void }} bookkeeping
 * @returns {{ applied: number, lifted: number }}
 */
export function syncAgents(agents, enabled, bookkeeping) {
  let applied = 0
  let lifted = 0
  for (const agent of Array.isArray(agents) ? agents : []) {
    const sessionId = typeof agent?.id === 'string' ? agent.id : ''
    if (sessionId === '') continue
    const result = applyRestriction(agent, enabled(sessionId), bookkeeping)
    if (result === 'applied') applied += 1
    if (result === 'lifted') lifted += 1
  }
  return { applied, lifted }
}
