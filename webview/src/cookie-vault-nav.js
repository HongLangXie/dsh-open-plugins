/**
 * cookie 仓库的两个"导航时机"钩子（0.15.4）：**导航前写回**、**导航后导出**。
 *
 * 为什么单独一个文件：`cookie-vault.js` 顶在 600 行上限（README.md 1.3）。
 * 这两个函数需要 cookie 仓库内部的几个私有函数（找端口 / 列目标 / 逐目标跑 / 读账本），
 * 用 `installNavHooks()` 在 `cookie-vault.js` 定义完之后注入进来——
 * 这样既不用循环 import，也不用把那几个函数复制一份。
 */

/** 由 `cookie-vault.js` 注入；未注入时两个钩子都安全返回。 */
let deps = null

/**
 * @param {{enabled:() => boolean, findPort:Function, listTargets:Function, forEachTarget:Function,
 *          readVault:Function, hostOf:Function, domainMatches:Function,
 *          sendTimeoutMs:number, exportTimeoutMs:number, exportCookies:Function,
 *          markRestored:Function, setReason:Function}} input
 */
export function installNavHooks(input) { deps = input }

/**
 * 导航**之前**把这个站的 cookie 写回 cookie jar（`openPageWithSession` 在导航前调它）。
 *
 * 为什么必须"之前"：写回如果发生在页面加载完之后，服务器已经在这次请求里发了一颗新的
 * JSESSIONID，我们写回去的那颗随即被覆盖——真机实测过（账本与页面上的 JSESSIONID 哈希不同）。
 *
 * **不抛、限时**：写不回去也照样导航。
 */
export async function restoreCookiesBeforeNavigate(input = {}) {
  if (deps === null || deps.enabled() !== true) return { written: 0, reason: 'cookie 仓库没开' }
  const url = String(input?.url ?? '')
  if (!/^https?:/i.test(url)) return { written: 0, reason: '不是 http/https 地址' }
  const wantHost = deps.hostOf(url)
  if (wantHost === '') return { written: 0, reason: '解析不出域名' }
  try {
    const found = await deps.findPort()
    if (found.port === null) return { written: 0, reason: found.reason }
    const vault = await deps.readVault()
    // 0.16.1：账本是**一罐**（vault.cookies；旧版 targets[] 由 readCookieVault 合并好了）。
    // 按 cookie 自己的 domain 匹配，不再按"导出那一刻哪个标签页活着"分组挑。
    const jar = Array.isArray(vault.cookies) ? vault.cookies : []
    const now = Date.now()
    const want = jar.filter(function (cookie) {
      const expires = Number(cookie.expires)
      const alive = !(Number.isFinite(expires) && expires > 0 && expires * 1000 <= now)
      return alive && deps.domainMatches(cookie.domain, wantHost)
    })
    if (want.length === 0) return { written: 0, reason: `账本里没有 ${wantHost} 的 cookie` }
    let targets = []
    try { targets = await deps.listTargets(found.port) } catch (error) {
      return { written: 0, reason: `读不到目标列表：${error?.message ?? error}` }
    }
    if (targets.length === 0) return { written: 0, reason: '调试口上现在没有 webview 目标' }
    // 保留端口（OA 是 :1021）：url 的 origin 带端口，set cookie 才落在同一个 host
    let origin = ''
    try { const parsed = new URL(url); origin = `${parsed.protocol}//${parsed.host}` } catch { origin = '' }
    if (!origin) return { written: 0, reason: '解析不出目标 origin' }
    // 优先挑一个 host 就是它的活目标（同一个分区）；没有就借用任意一个活目标——cookie 罐是分区级的
    const target = targets.find(function (item) { return deps.hostOf(item.url) === wantHost }) ?? targets[0]
    let written = 0
    let failed = 0
    await deps.forEachTarget({
      port: found.port, targets: [target], deadline: Date.now() + deps.exportTimeoutMs,
      async run({ sessionId, cdp }) {
        await cdp.send('Network.enable', {}, deps.sendTimeoutMs, sessionId).catch(function () { /* 已启用 */ })
        // 导航前**强制写入**（页还没加载，写的就是登录态）；后台每拍的那种写回只补缺失，见 cookie-vault.js
        for (const cookie of want) {
          const params = {
            name: cookie.name, value: cookie.value, domain: cookie.domain,
            path: cookie.path || '/', url: origin,
            httpOnly: cookie.httpOnly === true, secure: cookie.secure === true,
          }
          if (Number.isFinite(cookie.expires) && cookie.expires > 0) params.expires = cookie.expires
          try {
            const result = await cdp.send('Network.setCookie', params, deps.sendTimeoutMs, sessionId)
            if (result?.success === true) written += 1
            else failed += 1
          } catch { failed += 1 }
        }
      },
    })
    if (written > 0) deps.markRestored(written, failed)
    input?.logger?.debug?.(`webview: cookie 仓库 导航前为 ${wantHost} 写回 ${written} 条（失败 ${failed}）`)
    return { written, failed, reason: `导航前为该站写回 ${written} 条（失败 ${failed}）` }
  } catch (error) {
    return { written: 0, reason: `导航前写回失败：${error?.message ?? error}` }
  }
}

/**
 * 导航完成之后导出一次（`openPageWithSession` 末尾调它）。
 * **不 await、不抛**：页面已经打开了，这件事成不成都不该改变那条工具的结论。
 */
export function exportAfterNavigation(input = {}) {
  if (deps === null || deps.enabled() !== true) return
  void deps.exportCookies({ logger: input.logger }).catch(function (error) {
    deps.setReason(`导航后导出失败：${error?.message ?? error}`)
  })
}
