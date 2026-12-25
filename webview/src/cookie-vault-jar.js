/**
 * cookie 仓库的「整罐」逻辑（0.16.1）：**按浏览器分区存一份 cookie 罐，写回按 cookie 自己的 domain 匹配**。
 *
 * 为什么要有这一版（2026-12-23 真机：重启后 某些站点掉登录、OA 十多分钟后也掉）：
 *   - CDP 的 `Network.getAllCookies` 返回的是**整个浏览器分区**的 cookie，不是"某个标签页的"。
 *     0.15.x 却把整罐 cookie 挂在每个导出目标（`{targetId,url}`）下面，写回时按"目标 url 的 host"
 *     挑一份 → 只有当时被导出过的 host 能写回；某些站点那种重启后停在登录页 / 没打开的站
 *     根本没有对应分组，**永远轮不到它写回**。
 *   - 每次导出时只从"当前罐"取：重启后还没访问过的站，它的 cookie 会被第一次导出**直接抹掉**
 *     （某些站点的会话 cookie 就是这么没的）。
 *   - 每 60 秒的 tick 写回是**盲目覆盖**：站点刚轮换的新 cookie 会被上一拍导出的旧值盖回去，
 *     服务端随即判会话失效 → OA / GitHub 被顶掉登录。
 *
 * 这一版的规矩：
 *   1. 账本是**一个罐**：`{version:2, savedAt, cookies:[...]}`；旧账本（version:1，targets[]）读的时候
 *      合并成一罐，不迁移文件。
 *   2. 导出是**增量合并**：正在罐里出现的站点域名以实时罐为准（登录页上的域名除外，保留旧的），
 *      实时罐里没有的域名**保留旧值**（重启后没访问的站不会丢）。
 *   3. 后台写回只补**缺失**的 cookie；已存在且未过期的一律不覆盖（`cookie-vault.js`）。
 *   4. 写回前（导航前）允许强制写入：那时站点页面还没加载，旧值就是"登录态"。
 *
 * 纯函数、不碰 IO / CDP / 凭据值外露；`cookie-vault.js` 直接 import。
 */

/**
 * cookie 的 domain 能不能落到这个 host 上：
 *   - `.example.com`（点前缀 = domain cookie）覆盖 `example.com` 与 `a.example.com`，但不覆盖 `notexample.com`；
 *   - `example.com`（没有点前缀 = host-only cookie）**只匹配自己**，不发给子域
 *     （Chromium 就是这么存的：`github.com` 的 `user_session` 是 host-only，`api.github.com` 收不到它）。
 */
export function domainMatches(cookieDomain, host) {
  const raw = String(cookieDomain ?? '').trim().toLowerCase()
  const target = String(host ?? '').trim().toLowerCase()
  if (raw === '' || target === '') return false
  if (raw.startsWith('.')) {
    const domain = raw.slice(1)
    return target === domain || target.endsWith(`.${domain}`)
  }
  return target === raw
}

/** 从 URL 取 hostname（不带端口；cookie 不看端口）。解析不出来回空串。 */
export function hostOfUrl(url) {
  try {
    const parsed = new URL(String(url ?? ''))
    if (!['http:', 'https:'].includes(parsed.protocol)) return ''
    return parsed.hostname.toLowerCase()
  } catch {
    return ''
  }
}

/** cookie 的唯一键：同名、同 domain、同 path 才算同一个。 */
export function cookieKey(cookie) {
  return `${String(cookie?.name ?? '')}\u0000${String(cookie?.domain ?? '').toLowerCase()}\u0000${String(cookie?.path ?? '/') || '/'}`
}

/** 这条 cookie 过期没有（`expires <= 0` = 会话 cookie，不算过期）。 */
export function cookieExpired(cookie, now = Date.now()) {
  const expires = Number(cookie?.expires)
  return Number.isFinite(expires) && expires > 0 && expires * 1000 <= now
}

/** 一条 cookie 抹成固定形状（**只留这八个字段**，其余如 partitionKey 丢掉）。 */
export function pickCookie(raw) {
  return {
    name: String(raw?.name ?? ''),
    value: String(raw?.value ?? ''),
    domain: String(raw?.domain ?? ''),
    path: String(raw?.path ?? '/'),
    expires: Number.isFinite(raw?.expires) ? raw.expires : -1,
    httpOnly: raw?.httpOnly === true,
    secure: raw?.secure === true,
    sameSite: typeof raw?.sameSite === 'string' ? raw.sameSite : '',
  }
}

/**
 * 把旧账本（targets[] 各自带一份 cookies）或新账本（cookies[]）统一成一罐；按 键 去重。
 *
 * @param {object|null} vault 账本（version 1 或 2）
 * @returns {Array<object>} cookie 数组（固定八字段）
 */
export function unifyVault(vault) {
  const out = []
  const seen = new Set()
  const push = function (raw) {
    if (!raw || typeof raw !== 'object') return
    const cookie = pickCookie(raw)
    if (!cookie.name || !cookie.domain) return
    const key = cookieKey(cookie)
    if (seen.has(key)) return
    seen.add(key)
    out.push(cookie)
  }
  if (Array.isArray(vault?.cookies)) {
    for (const raw of vault.cookies) push(raw)
  }
  if (Array.isArray(vault?.targets)) {
    for (const target of vault.targets) {
      if (!target || !Array.isArray(target.cookies)) continue
      for (const raw of target.cookies) push(raw)
    }
  }
  return out
}

/**
 * 这个 host 能用的 cookie：domain 匹配、且未过期。
 *
 * @param {Array<object>} cookies
 * @param {string} host hostname（不带端口）
 * @param {number} [now]
 */
export function cookiesForHost(cookies, host, now = Date.now()) {
  const list = Array.isArray(cookies) ? cookies : []
  return list.filter(function (cookie) {
    return domainMatches(cookie.domain, host) && !cookieExpired(cookie, now)
  })
}

/**
 * 导出时的增量合并。
 *
 * @param {{live:Array<object>, previous:Array<object>, skipHosts?:string[], now?:number}} input
 *   live = 这一拍从实时罐读到的 cookie；previous = 账本里原有的一罐；
 *   skipHosts = 这些 host 当前停在登录页（实时值不可信，保留旧值）。
 * @returns {Array<object>} 合并后的新一罐
 */
export function mergeExport(input) {
  const now = Number.isFinite(input?.now) ? input.now : Date.now()
  const skipHosts = Array.isArray(input?.skipHosts) ? input.skipHosts.filter(Boolean) : []
  const live = (Array.isArray(input?.live) ? input.live : []).map(pickCookie).filter(function (cookie) {
    return cookie.name && cookie.domain && !cookieExpired(cookie, now)
  })
  const previous = unifyVault({ cookies: Array.isArray(input?.previous) ? input.previous : [] })

  /** 登录页上的域名：实时值不可信 → 用旧值 */
  const skippedDomain = function (cookie) {
    return skipHosts.some(function (host) { return domainMatches(cookie.domain, host) })
  }
  /** 这个旧 cookie 的"站点"在实时罐里出现过没有（双向匹配）。出现过 = 这一站以实时罐为准 */
  const presentInLive = function (cookie) {
    return live.some(function (item) {
      return domainMatches(item.domain, cookie.domain) || domainMatches(cookie.domain, item.domain)
    })
  }

  const out = []
  const seen = new Set()
  const push = function (cookie) {
    const key = cookieKey(cookie)
    if (seen.has(key)) return
    seen.add(key)
    out.push(cookie)
  }
  // 1) 实时罐里的（登录页域名除外）
  for (const cookie of live) {
    if (skippedDomain(cookie)) continue
    push(cookie)
  }
  // 2) 旧账本里的：登录页域名一律保留旧值；实时罐里**整个域名都没出现**的（重启后没访问）也保留旧值
  for (const cookie of previous) {
    if (cookieExpired(cookie, now)) continue
    if (skippedDomain(cookie) || !presentInLive(cookie)) push(cookie)
  }
  return out
}
