/**
 * 看门狗"当前这一页对应哪个站点"的纯逻辑（0.16.0 从 `login-watchdog.js` 拆出，那边已贴 600 行）。
 *
 * 同 host 多条（工作号 / 个人号）时**按最近使用选**：在访问历史里找"host 相同、且路径对得上该站 url"
 * 的最近一条，谁最新用谁。选不出来（没有历史 / 最近那条同时对得上好几个）就**放弃**——
 * 接错账户比"这次没自动登录"危险得多。纯函数、不碰 IO，所以能单独测。
 */

/** URL → 参与匹配的几段；不是 http/https 就返回 null（about:blank 不参与）。 */
export function parseUrl(value) {
  try {
    const parsed = new URL(String(value ?? ''))
    if (!['http:', 'https:'].includes(parsed.protocol)) return null
    return { host: parsed.host.toLowerCase(), path: parsed.pathname || '/', href: parsed.href }
  } catch {
    return null
  }
}

/**
 * 当前地址落到哪条站点上。
 *
 * 同 host 多条（工作号 / 个人号）时**按最近使用选**：在访问历史（`library.json` 的 history，
 * 新的在前）里找"host 相同、且路径能对上该站 url"的最近一条，谁最新就用谁。
 * 选不出来（没有历史 / 最近那条同时对得上好几个）就**放弃**——接错账户比"这次没自动登录"
 * 危险得多，调用方据此推一条 notice 说清"不猜账号"。
 *
 * @param {Array<object>} sites 站点段（已规整）
 * @param {Array<object>} history 访问历史（新的在前）
 * @param {string} pageUrl 当前页地址
 * @returns {{site: null|object, candidates: number, reason: string}}
 */
export function pickSite(sites, history, pageUrl) {
  const page = parseUrl(pageUrl)
  if (!page) return { site: null, candidates: 0, reason: '当前地址不是 http/https（about:blank 之类），不参与站点匹配' }
  const list = sites.filter(function (site) {
    const parsed = parseUrl(site.url)
    return parsed !== null && parsed.host === page.host
  })
  if (list.length === 0) return { site: null, candidates: 0, reason: `站点里没有 host 为 ${page.host} 的站` }
  if (list.length === 1) return { site: list[0], candidates: 1, reason: '' }

  const scored = list.map(function (site) {
    const parsed = parseUrl(site.url)
    const at = history.findIndex(function (item) {
      const visit = parseUrl(item.url)
      if (visit === null || visit.host !== page.host) return false
      return parsed === null ? false : visit.path.indexOf(parsed.path) === 0
    })
    return { site, at: at < 0 ? Number.POSITIVE_INFINITY : at }
  })
  scored.sort(function (left, right) { return left.at - right.at })
  const names = list.map(function (site) { return site.name }).join(' / ')
  const best = scored[0]
  if (!Number.isFinite(best.at)) {
    return {
      site: null,
      candidates: list.length,
      reason: `这个 host 有 ${list.length} 个站点（${names}），访问历史里没有能判断"最近用的是哪个"的记录：不猜账号`,
    }
  }
  if (scored.length > 1 && scored[1].at === best.at) {
    return {
      site: null,
      candidates: list.length,
      reason: `最近一次访问同时对得上这几个站点（${names}），分不清该用哪个账号：不猜`,
    }
  }
  return { site: best.site, candidates: list.length, reason: '' }
}
