/**
 * "同一时刻只跑一段登录"：0.8.0 起三个入口共用这一把闸。
 *
 * 为什么需要：`loginFlow` 会真的**开页、填表、点登录**。0.8.0 之后碰它的有三处：
 *   1. 客户端点「登录」的意图（`panel.js`，客户端在页面落到已知站点时会自己发一条）；
 *   2. `page_login` 工具（`login-tool.js`）；
 *   3. 打开站点时的会话恢复（`session-resume.js`：快照没救回来就补一次账号密码登录）。
 * 三处撞在一起的表现是：一段刚把账号填好，另一段把页面 reload 掉——于是两边都报"找不到元素"，
 * 而人看到的是"登录按钮点了没反应"。
 *
 * 两条约定：
 *   - `beginLogin` **不排队**：抢不到就当场说"谁在跑"，调用方据此跳过 / 等待，绝不后果自负地并行跑；
 *   - **有界**：占用超过 `LOGIN_STALE_MS` 视为上一段异常退出（进程没来得及释放），自动作废——
 *     宁可放行一次，也不能把人永久锁在"正在登录"里。
 */

/** 占用多久算"上一段没正常结束"（登录链本身 60 秒，留足余量）。 */
export const LOGIN_STALE_MS = 180_000

let current = null

/** 现在有没有人在登录（给"要不要等"的调用方看；`null` = 空闲）。 */
export function loginInFlight() {
  if (!current) return null
  if (Date.now() - current.at >= LOGIN_STALE_MS) {
    current = null
    return null
  }
  return { site: current.site, source: current.source, at: current.at, waitedMs: Date.now() - current.at }
}

/**
 * 抢登录闸。
 *
 * @param {string} site 站点名（只用于回话，不参与判断）
 * @param {string} source 谁在登录：`intent` / `tool` / `session-resume`（排查时一眼看出是谁占着）
 * @returns {{ok: true, ticket: object} | {ok: false, holder: object}}
 */
export function beginLogin(site, source) {
  const holder = loginInFlight()
  if (holder !== null) return { ok: false, holder }
  current = { site: String(site ?? ''), source: String(source ?? ''), at: Date.now() }
  return { ok: true, ticket: current }
}

/**
 * 释放登录闸。**只认自己那张票**：拿旧票释放别人的占用是这里最不该有的 bug。
 * 票据对不上就什么都不做（也就不可能"误放行"另一段）。
 *
 * @param {object} [ticket] `beginLogin` 返回的 ticket
 */
export function endLogin(ticket) {
  if (!ticket || current !== ticket) return false
  current = null
  return true
}
