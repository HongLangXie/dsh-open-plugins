/**
 * 这个 agent 是不是"顶层"（使用者的那个会话），而不是被派出去的子智能体。
 *
 * 权威判据是 `session.header.origin === 'subagent'`（宿主自己也这么判），
 * 深度用 `delegationDepth`。**不要用 `parentSession`**：fork 出来的顶层会话也带它。
 *
 * **判不出来时返回 false**：拿不到头部就**不动**——宁可这条限制这次没上，
 * 也不要把子智能体一起锁死（那会让整条委派链彻底干不了活）。
 *
 * @param {object | undefined} agent
 * @returns {boolean}
 */
export function isTopLevel(agent) {
  const header = agent?.session?.header ?? agent?.header
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent') return false
  const depth = header.delegationDepth
  if (typeof depth === 'number' && Number.isFinite(depth)) return depth === 0
  if (depth === undefined || depth === null) return true
  return false
}

/**
 * 会话 id：**优先 `agent.id`**，再 `session.id`，最后 `session.header.id`。
 *
 * 为什么把 `agent.id` 放第一位（2026-11-17 实测）：现宿主的 `ToolExecutionInput.agent`
 * 与 `agent/created` 的 payload 都是极简的 `Agent = { readonly id: SessionId }`——
 * 没有 `session` 字段。旧实现只认 `session.id` / `session.header.id`，于是**永远拿到 undefined**，
 * 档位一律读成 `off`：闸门自我禁用、解释段变成空串，而**没有任何报错**。
 * 症状就是"测试会话明明切了加急，却既不催也不拒"。
 */
export function sessionIdOf(agent) {
  const direct = agent?.id
  if (typeof direct === 'string' && direct) return direct
  const id = agent?.session?.id ?? agent?.session?.header?.id
  return typeof id === 'string' && id ? id : undefined
}

/**
 * 去「多子任务模式」开关文件里查哪个会话：**顶层用自己的 id，子智能体用父会话的 id**。
 *
 * 为什么子智能体要跟着父级：解释段在 system prompt 里，父子**逐字节相同**时子级才能命中
 * 父级的前缀缓存（见 `guard.js` 文件头）。如果父子各查各的开关，"父级开着、子级关着"
 * 会让子级少一段，那一段之后的所有内容全部重算。
 *
 * 父 id 拿不到时退回自己的 id：最坏结果只是那一个子智能体少一段文本，不会崩、也不会误伤。
 *
 * @param {object | undefined} agent
 * @returns {string | undefined}
 */
export function modeKeyOf(agent) {
  const header = agent?.session?.header ?? agent?.header
  if (!header || typeof header !== 'object') return sessionIdOf(agent)
  if (isTopLevel(agent)) return sessionIdOf(agent)
  const parent = header.parentSession
  if (typeof parent === 'string' && parent) return parent
  if (parent && typeof parent === 'object' && typeof parent.id === 'string' && parent.id) return parent.id
  return sessionIdOf(agent)
}

/** 会话工作目录：规模探针要数的是这个目录。 */
export function cwdOf(session) {
  const cwd = session?.header?.cwd ?? session?.cwd
  return typeof cwd === 'string' && cwd.trim() ? cwd : undefined
}
