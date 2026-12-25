/**
 * 判活：决定一个会话"现在能不能删"。
 *
 * 这个文件是本插件唯一的"危险判据"，规则全部来自 `@was35/dsh-reclaim` 的
 * 实测结论（`lib/liveness.js` 文件头那张表），照抄它而不是自己发明，理由有三：
 *
 *   1. **活着 = `ctx.sessions.get(id) !== undefined`**。这是唯一精确的"进程里加载着"判据，
 *      **不是** `SessionSummary.running`。
 *   2. **`running` = Agent 正在跑一轮**，来自 `agents.get(id)?.status === 'running'`。
 *      它**不是**存活判据：一个加载着、等输入的会话与一个冷会话在它眼里一样。它是危险档的并集条件。
 *   3. **服务拿不到时必须报 `unknown`，不能报"没人在跑"**。
 *      `ctx.get('sessions')` 在宿主拆卸过程中真的会返回 `undefined`；
 *      把它当成空集合，就正好会在关机那一刻把活会话判成可删 —— 最坏的时机。
 *
 * 另外两条保守：
 *   - `running` 窗口最短可到 ~117ms，任何"看一眼存下来"的快照都会漏掉它。
 *     **判活必须在动手那一刻重读**，调用方的快照只能用于显示。
 *   - 两个探针互相矛盾（Agent 说在跑、会话表不认识这个 id）不是可以猜的状态，报 `unknown`。
 *
 * 只读：两次服务查找，不改任何东西。
 */

/** 判活四种状态。 */
export const LIVENESS_STATES = Object.freeze(['running', 'idle-live', 'not-live', 'unknown'])

/** 必须阻止删除的状态（只有 `not-live` 才允许删）。 */
export const DANGEROUS_LIVENESS_STATES = Object.freeze(['running', 'idle-live', 'unknown'])

function describeCause(cause) {
  const name = cause?.name ?? 'Error'
  const message = cause?.message ?? String(cause)
  return `${name}: ${message}`
}

/**
 * 读两个宿主服务。
 * @param {object} ctx
 * @returns {{sessions:object|null, agents:object|null, reason:string|null}}
 */
export function readLivenessServices(ctx) {
  let sessions = null
  let agents = null
  const reasons = []
  try {
    sessions = ctx?.get?.('sessions') ?? null
  } catch (cause) {
    reasons.push(`ctx.get("sessions") 抛出 ${describeCause(cause)}`)
  }
  try {
    agents = ctx?.get?.('agents') ?? null
  } catch (cause) {
    reasons.push(`ctx.get("agents") 抛出 ${describeCause(cause)}`)
  }
  if (sessions === null) reasons.push('会话服务不可用')
  return { sessions, agents, reason: reasons.length > 0 ? reasons.join('；') : null }
}

/**
 * 判定一个会话的存活状态。
 *
 * @param {object} ctx 宿主上下文
 * @param {string} sessionId
 * @returns {'running'|'idle-live'|'not-live'|'unknown'}
 */
export function classifyLiveness(ctx, sessionId) {
  const id = String(sessionId ?? '').trim()
  if (id === '') return 'unknown'
  const { sessions, agents } = readLivenessServices(ctx)
  if (sessions === null || typeof sessions.get !== 'function') return 'unknown'

  let loaded
  try {
    loaded = sessions.get(id)
  } catch {
    return 'unknown'
  }

  let running = null
  if (agents !== null && typeof agents.get === 'function') {
    try {
      running = agents.get(id)?.status === 'running'
    } catch {
      running = null
    }
  }

  if (loaded === undefined || loaded === null) {
    // 会话表说不认识它；如果 Agent 说它在跑，两边矛盾 —— 报 unknown，不猜。
    if (running === true) return 'unknown'
    return 'not-live'
  }
  if (running === null) return loaded ? 'idle-live' : 'unknown'
  return running ? 'running' : 'idle-live'
}

/**
 * 造一个"批量判活"函数，供 `retention.selectExpired()` 使用。
 *
 * 两种失败都落向安全方向：服务不可用时**全部**返回 `unknown`（= 一条都不删）。
 * @param {object} ctx
 * @returns {(sessionId: string) => 'running'|'idle-live'|'not-live'|'unknown'}
 */
export function makeLivenessProbe(ctx) {
  const { sessions } = readLivenessServices(ctx)
  const servicesUsable = sessions !== null && typeof sessions.get === 'function'
  return (sessionId) => {
    if (!servicesUsable) return 'unknown'
    return classifyLiveness(ctx, sessionId)
  }
}

/** 人话解释一个存活状态。 */
export function describeLiveness(state) {
  switch (state) {
    case 'running':
      return '正在跑一轮（Agent 忙）'
    case 'idle-live':
      return '已加载在内存里（可能在等你输入）'
    case 'not-live':
      return '没加载（冷会话）'
    case 'unknown':
      return '判不了（宿主服务不可用或信号矛盾）'
    default:
      return String(state)
  }
}
