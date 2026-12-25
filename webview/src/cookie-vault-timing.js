/**
 * cookie 仓库的"时机"部分（0.15.3）：启动写回、导航后导出、客户端在线判据。
 *
 * 为什么单独一个文件：`cookie-vault.js` 顶在 600 行上限（README.md 1.3），而这些函数只依赖
 * "导出 / 写回 / 判登录页"三件事——由调用方注入进来，两个文件都不超限。
 */

/** 写回之后等页面自己按新 cookie 重排（站点常在这一小段时间里刷新会话）。 */
export const RESTORE_SETTLE_MS = 6_000

/** 客户端的"在线"判据：`hub` 没给就不管（导出本身走调试口，不依赖客户端）。 */
export function clientOnline(hub) {
  if (hub === null || hub === undefined) return null
  const snap = typeof hub.snapshot === 'function' ? hub.snapshot() : null
  return Number(snap?.client?.polls ?? 0) > 0
}

/**
 * 启动后那一次写回 + 写回后的判据（失败只记结论，不抛）。
 *
 * @param {{runtime:object, deps:{restoreCookies:Function, probeLoginPage:Function,
 *          exportCookies:Function, sleep:Function}, logger?:object, dshHome:string}} input
 */
export async function runStartupRestore(input) {
  const runtime = input.runtime
  if (runtime.running !== true) return
  const { restoreCookies, probeLoginPage, exportCookies, sleep } = input.deps
  const logger = input.logger
  const restored = await restoreCookies().catch(function (error) { return { written: 0, reason: String(error?.message ?? error) } })
  runtime.reason = `启动写回：${restored.reason ?? ''}`
  if (!(restored.written > 0)) return
  await sleep(RESTORE_SETTLE_MS)
  if (runtime.running !== true) return
  const probe = await probeLoginPage().catch(function (error) { return { ok: false, hasPassword: false, reason: String(error?.message ?? error) } })
  if (probe.ok !== true) { runtime.reason = `启动写回后判登录页没成（${probe.reason}）`; return }
  if (probe.hasPassword !== true) { runtime.reason = `启动写回 ${restored.written} 条，页面已不在登录页`; return }
  const again = await exportCookies().catch(function (error) { return { ok: false, reason: String(error?.message ?? error) } })
  runtime.reason = `启动写回 ${restored.written} 条后页面仍是登录页（登录页 cookie 不再覆盖账本，这次导出只记录）：${again.ok === true ? `${again.counts?.cookies ?? 0} 条` : again.reason}`
  logger?.info?.(`webview: cookie 仓库 ${runtime.reason}`)
}

/**
 * 每一拍：**先补写回、再导出**（顺序不能反：导出会把写回前的 cookie 拍下来）。
 *
 * @param {{runtime:object, hub?:object, logger?:object,
 *          deps:{restoreCookies:Function, exportCookies:Function}}} input
 * @returns {Promise<void>}
 */
export async function runTick(input) {
  const runtime = input.runtime
  if (runtime.running !== true) return
  const { restoreCookies, exportCookies } = input.deps
  if (clientOnline(input.hub) === false) {
    runtime.reason = '客户端半边还没来轮询（「网站」页签没打开），这一拍跳过'
    return
  }
  let wroteThisTick = false
  const hasVault = (runtime.counts.cookies ?? 0) > 0
  if (hasVault && runtime.restoreInFlight !== true) {
    runtime.restoreInFlight = true
    try {
      const restored = await restoreCookies()
      wroteThisTick = (restored.written ?? 0) > 0
      if (wroteThisTick) {
        runtime.reason = `补写回：${restored.reason ?? ''}`
        input.logger?.info?.(`webview: cookie 仓库 补写回 ${restored.written} 条`)
      }
    } catch (error) {
      runtime.reason = `补写回失败：${error?.message ?? error}`
    } finally {
      runtime.restoreInFlight = false
    }
  }
  const result = await exportCookies().catch(function (error) { return { ok: false, reason: String(error?.message ?? error) } })
  if (result.ok !== true && result.skipped !== 'login-page') runtime.reason = String(result.reason ?? '')
  else if (result.ok === true && wroteThisTick !== true) runtime.reason = String(result.reason ?? '')
}
