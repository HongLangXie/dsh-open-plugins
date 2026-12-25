/**
 * cookie 仓库的导出 / 写回实现（0.16.1 从 `cookie-vault.js` 搬出，那边超过 600 行上限）。
 * 状态与端口发现由 `cookie-vault.js` 通过 installSyncHooks 注入；本文件不持有运行时状态。
 * 关键规则见 `cookie-vault-jar.js` 文件头（整罐一份、增量合并、后台只补缺失、导航前强制写入）。
 */
import { cookieExpired, cookieKey, cookiesForHost, domainMatches, hostOfUrl, mergeExport, pickCookie } from './cookie-vault-jar.js'

let deps = null

/** 由 `cookie-vault.js` 在定义完辅助函数之后注入。 */
export function installSyncHooks(input) { deps = input }

function hostOf(url) { return hostOfUrl(url) }
function originOf(url) {
  try { const parsed = new URL(String(url ?? '')); return `${parsed.protocol}//${parsed.host}` } catch { return '' }
}
export async function exportCookies(input = {}) {
  const { runtime, findDebugPort, listWebviewTargets, forEachTarget, probeLogin, readCookieVault, writeVault, cookieVaultFile, MAX_COOKIES, MAX_VALUE_BYTES, EXPORT_TIMEOUT_MS, SEND_TIMEOUT_MS, asText, noop } = deps
  const dshHome = input.dshHome ?? resolveDshHome()
  const logger = input?.logger
  const deadline = Date.now() + EXPORT_TIMEOUT_MS
  const file = cookieVaultFile(dshHome)
  const zero = { targets: 0, cookies: 0, httpOnly: 0, dropped: 0, written: 0, skipped: 0, failed: 0 }
  const fail = function (reason, extra = {}) {
    runtime.reason = reason
    return { ok: false, saved: false, port: runtime.port, file, savedAt: '', counts: { ...zero, ...(extra.counts ?? {}) }, domains: [], failures: extra.failures ?? [], reason }
  }

  const found = await findDebugPort({ dshHome })
  if (found.port === null) return fail(found.reason)
  runtime.port = found.port
  runtime.portSource = found.source

  let targets = []
  try { targets = await listWebviewTargets(found.port) } catch (error) {
    return fail(`调试口 ${found.port} 上读不到目标列表：${error?.message ?? error}`)
  }
  if (targets.length === 0) return fail('调试口上现在没有 webview 目标（「网站」页签没打开过页面）')

  // 0.16.1：**整罐只取一次**（CDP 的 getAllCookies 本来就是浏览器分区级的，不是"某个标签页的"）。
  // 每个目标只做一件事：问它是不是登录页（是 → 该域名这一拍不采信实时值，保留账本旧值）。
  // 以前是每个目标各取一份整罐、再按"目标 url 的 host"分组 → 没导出到的 host 永远写不回去；
  // 而且三个目标串行跑共享 30 秒预算，OA 那种慢页一拖，后面的目标就被 deadline 截掉了。
  const skippedLoginPages = []
  let liveJar = null
  let failures = []
  let attached = 0
  try {
    failures = await forEachTarget({
      port: found.port, targets, deadline,
      async run({ targetId, sessionId, cdp, url, deadline: til }) {
        attached += 1
        const login = await probeLogin(cdp, sessionId, SEND_TIMEOUT_MS)
        if (login.ok === true && login.hasPassword === true) {
          skippedLoginPages.push({ targetId, url: login.url || url })
        }
        if (liveJar !== null) return
        await cdp.send('Network.enable', {}, SEND_TIMEOUT_MS, sessionId).catch(noop)
        const result = await cdp.send('Network.getAllCookies', {}, Math.max(1_000, til - Date.now()), sessionId)
        if (Array.isArray(result?.cookies)) liveJar = result.cookies
      },
    })
  } catch (error) { return fail(`连调试口失败：${error?.message ?? error}`) }

  if (liveJar === null) {
    const why = failures.map(function (item) { return item.reason }).join('；') || '没连上任何一个 webview 目标'
    return fail(`取不到实时 cookie 罐：${why}`, { failures })
  }

  const skipHosts = skippedLoginPages.map(function (item) { return hostOfUrl(item.url) }).filter(Boolean)
  let droppedValue = 0, droppedPartitioned = 0, droppedCap = 0
  const live = []
  for (const raw of liveJar) {
    // 分区 cookie（CHIPS）要靠 partitionKey 才能原样写回，没有它等于换了一个 cookie：丢掉并计数
    if (raw?.partitionKey !== undefined) { droppedPartitioned += 1; continue }
    const cookie = pickCookie(raw)
    if (!cookie.name || !cookie.domain) continue
    if (Buffer.byteLength(cookie.value, 'utf8') > MAX_VALUE_BYTES) { droppedValue += 1; continue }
    if (live.length >= MAX_COOKIES) { droppedCap += 1; continue }
    live.push(cookie)
  }

  // 增量合并：实时罐里出现的站点以实时值为准（登录页域名除外）；实时罐里没有的域名保留旧账本的值
  const previousVault = await readCookieVault({ dshHome })
  const merged = mergeExport({ live, previous: previousVault.cookies, skipHosts, now: Date.now() }).slice(0, MAX_COOKIES)
  if (merged.length === 0) {
    const reason = '实时罐与旧账本合并后一条 cookie 也没有：这一拍不写盘（不拿空罐覆盖旧账本）'
    runtime.reason = reason
    return { ok: false, saved: false, port: found.port, file, savedAt: '', counts: { ...zero }, domains: [], failures, reason }
  }
  const httpOnly = merged.filter(function (cookie) { return cookie.httpOnly === true }).length
  const savedAt = new Date().toISOString()
  try { await writeVault(file, { version: 2, savedAt, cookies: merged }) } catch (error) {
    return fail(`写不进 ${file}（${error?.code ?? 'unknown'}）：${error?.message ?? error}`, { failures, counts: { targets: attached, cookies: merged.length, httpOnly, dropped: droppedValue + droppedPartitioned + droppedCap } })
  }

  const domains = Array.from(new Set(merged.map(function (cookie) { return cookie.domain }))).sort()
  const keptFromVault = merged.length - live.length
  const counts = {
    targets: attached,
    cookies: merged.length,
    httpOnly,
    dropped: droppedValue + droppedPartitioned + droppedCap,
    written: 0, skipped: 0, failed: failures.length,
  }
  runtime.lastExportAt = savedAt
  // 只覆盖"导出"那几个计数：写回那三项（written / skipped / failed）留给写回自己报，
  // 否则 60 秒后的下一次导出会把"上次写回了几条"抹成 0，`page_state` 里看起来像从没写回过。
  runtime.counts = { ...runtime.counts, targets: counts.targets, cookies: counts.cookies, httpOnly: counts.httpOnly, dropped: counts.dropped }
  runtime.reason = `已导出 ${merged.length} 条（${domains.length} 个域名，httpOnly ${httpOnly} 条）到 ${file}`
    + (skippedLoginPages.length > 0 ? `；登录页上的域名这一拍保留旧值（${skippedLoginPages.length} 个目标）` : '')
  logger?.debug?.(`webview: cookie 仓库导出 ${merged.length} 条（实时 ${live.length} 条 + 旧账本补 ${Math.max(0, keptFromVault)} 条）/ ${domains.join(',')}（httpOnly ${httpOnly}，丢弃 ${counts.dropped}）`)
  return { ok: true, saved: true, port: found.port, file, savedAt, counts, domains, dropped: { value: droppedValue, partitioned: droppedPartitioned, cap: droppedCap }, failures, reason: runtime.reason, skippedLoginPages }
}



/**
 * 写回一次：账本 → 逐个 webview 目标 → `Network.setCookie` 逐条写。
 * 只写"目标还在、且 cookie 的 domain 落在这个 host 上"的；其余跳过并计数。每条失败不影响其它条。
 */
export async function restoreCookies(input = {}) {
  const { runtime, findDebugPort, listWebviewTargets, forEachTarget, probeLogin, readCookieVault, writeVault, cookieVaultFile, MAX_COOKIES, MAX_VALUE_BYTES, EXPORT_TIMEOUT_MS, SEND_TIMEOUT_MS, asText, noop } = deps
  const dshHome = input.dshHome ?? resolveDshHome()
  const logger = input?.logger
  const done = function (reason, extra = {}) {
    runtime.reason = reason
    // `targets` 用这一次真正写了几个目标（不给就保留上一次导出的数），否则"刚启动就写回"时
    // `page_state` 会显示 written=7 却 targets=0，看起来自相矛盾
    const targets = extra.targets ?? runtime.counts.targets
    runtime.counts = { ...runtime.counts, targets, written: extra.written ?? 0, skipped: extra.skipped ?? 0, failed: extra.failed ?? 0 }
    return { ok: (extra.written ?? 0) > 0, port: runtime.port, written: runtime.counts.written, skipped: runtime.counts.skipped, failed: runtime.counts.failed, targets, reason }
  }

  const found = await findDebugPort({ dshHome })
  if (found.port === null) return done(`没有可用调试口：${found.reason}`)
  runtime.port = found.port
  runtime.portSource = found.source

  const vault = await readCookieVault({ dshHome })
  const jar = Array.isArray(vault.cookies) ? vault.cookies : []
  if (jar.length === 0) return done(vault.reason ? `账本读不出来：${vault.reason}` : `还没有导出过（${vault.file} 不存在或没有 cookie）`)

  let live = []
  try { live = await listWebviewTargets(found.port) } catch (error) {
    return done(`调试口 ${found.port} 上读不到目标列表：${error?.message ?? error}`)
  }
  if (live.length === 0) return done('调试口上现在没有 webview 目标（「网站」页签没打开过页面），这次不写回')

  const deadline = Date.now() + EXPORT_TIMEOUT_MS
  const counter = { written: 0, skipped: 0, failed: 0, targets: 0 }
  let failures = []
  try {
    failures = await forEachTarget({
      port: found.port, targets: live, deadline,
      async run({ targetId, sessionId, cdp, url, deadline: til }) {
        const liveHost = hostOf(url)
        const origin = originOf(url)
        // 0.16.1：**按 cookie 自己的 domain 匹配**，不再按"账本分组 url 的 host"挑一整组——
        // 整罐是浏览器分区级的，分组只是导出那一刻哪个标签页活着，跟 cookie 属于谁无关。
        const want = cookiesForHost(jar, liveHost)
        if (want.length === 0) { counter.skipped += 1; return }
        counter.targets += 1
        await cdp.send('Network.enable', {}, SEND_TIMEOUT_MS, sessionId).catch(noop)
        // 0.16.1：**只补缺失的 cookie**。0.15.x 每小时 60 拍把账本旧值写回、覆盖站点刚轮换的新值，
        // 服务端随即判会话失效（2026-12-23 真机：OA 十来分钟后掉登录、GitHub 刚登录就被顶掉）。
        let existing = []
        try {
          const current = await cdp.send('Network.getAllCookies', {}, Math.max(1_000, Math.min(SEND_TIMEOUT_MS, til - Date.now())), sessionId)
          existing = Array.isArray(current?.cookies) ? current.cookies : []
        } catch { existing = [] }
        const have = new Set()
        for (const raw of existing) {
          const cookie = pickCookie(raw)
          if (cookie.name && cookie.domain && !cookieExpired(cookie, Date.now())) have.add(cookieKey(cookie))
        }
        for (const cookie of want) {
          if (Date.now() > til) { counter.skipped += 1; continue }
          if (have.has(cookieKey(cookie))) { counter.skipped += 1; continue }
          const params = {
            name: cookie.name, value: cookie.value, domain: cookie.domain,
            path: cookie.path || '/', httpOnly: cookie.httpOnly === true, secure: cookie.secure === true,
          }
          if (origin) params.url = origin
          // expires ≤ 0 = 会话 cookie：不给 expires 才会被当成会话 cookie
          if (Number.isFinite(cookie.expires) && cookie.expires > 0) params.expires = cookie.expires
          // `SameSite=None` 必须配 secure，否则 Chromium 直接拒；这种情况退成默认（Lax），**如实计数**
          if (cookie.sameSite === 'Strict' || cookie.sameSite === 'Lax') params.sameSite = cookie.sameSite
          else if (cookie.sameSite === 'None' && cookie.secure === true) params.sameSite = 'None'
          try {
            const result = await cdp.send('Network.setCookie', params, SEND_TIMEOUT_MS, sessionId)
            if (result?.success === true) { counter.written += 1; have.add(cookieKey(cookie)) }
            else counter.failed += 1
          } catch (error) {
            counter.failed += 1
            failures.push({ targetId, name: cookie.name, reason: String(error?.message ?? error).slice(0, 200) })
          }
        }
      },
    })
  } catch (error) { return done(`连调试口失败：${error?.message ?? error}`, { ...counter }) }

  runtime.lastRestoreAt = new Date().toISOString()
  const tail = failures.length > 0 ? `；失败原因：${failures[0].reason}` : ''
  const reason = `补写回缺失 cookie ${counter.written} 条（已有的跳过 ${counter.skipped}，失败 ${counter.failed}）到 ${counter.targets} 个目标${tail}`
  logger?.debug?.(`webview: cookie 仓库写回 ${counter.written} 条 / 跳过 ${counter.skipped} / 失败 ${counter.failed}`)
  return done(reason, { ...counter })
}
