/**
 * 会话快照：**用页面脚本自己存 / 恢复登录态**（不指望宿主把分区落盘）。
 *
 * 为什么这么做：宿主给 webview 的分区是**内存会话**——Electron 的 `Partitions` 目录里
 * 根本没有我们这一份，重开就没了。但页面的 `document.cookie` 与 `localStorage` 是
 * **JS 可读可写**的（OA 上实测读得到 `loginidweaver` / `loginuuids` 这些非 httpOnly 的登录 cookie），
 * 所以"存会话"这件事可以交给页面自己：抓一份存盘，下次打开先写回去、再导航刷新一次，
 * 让站点按 cookie 重新认人。
 *
 * 两条硬约定：
 *   1. **有界**：cookie ≤ 200 条、storage ≤ 300 项、单项值 ≤ 8 KB，超出的**丢弃并计数**（`dropped`），
 *      绝不把整页 localStorage 原样塞进会话文件；抓取 / 写回各自 30 秒上限
 *      （客户端 `executeJavaScript` 另有 15 秒硬超时，所以脚本必须是同步的快脚本）；
 *   2. **不伪造**：httpOnly 的 cookie 页面读不到、也写不回去——这是浏览器规则，不是这里能绕的。
 *      "写回了多少条"只是**动作**，到底有没有登录态，由调用方用"页面上还有没有可见密码框"去验。
 *
 * 0.12.3（真机返工）：写回之后**导航到站点根**（`https://chat.deepseek.com/`），不再只刷新当前地址。
 * 原因是写回几乎总发生在 `/sign_in` 这类登录页上：登录页自己的 boot 脚本会把刚写回来的 token
 * 清掉（实测：写回后页面上"已登录"约 20 秒，随后自己退回 `/sign_in`、`userToken` 回到 30 字符、
 * `__appKit_userInfo` 的 id 变空）；而站点根会让 SPA 走"已登录"分支、拿 cookie / storage 认人。
 * `open` 命令本来就等 `did-finish-load`（`client.js` 的 `loadUrl`），导航语义与原来的刷新一致。
 *
 * 脚本随命令下发（`eval` 的 `args.code`）：函数体被 `toString()` 之后在网页里执行，
 * 所以**不许引用模块作用域**，只能用参数和自己声明的局部量（与 `page-scripts.js` 同一约定）。
 */
import { runPageCommand } from './runner.js'

/** 单次抓取 / 写回的上限。 */
export const SESSION_BUDGET_MS = 30_000
/** 写回之后的"导航刷新一次"要等整页加载，与 `page_open` 同口径给 45 秒。 */
const REFRESH_WAIT_MS = 45_000
/** cookie 写回时的有效时长：会话 cookie 也跨重启活下来才有意义（30 天）。 */
const MAX_AGE_SECONDS = 60 * 60 * 24 * 30

/** 把一段函数拼成可 `executeJavaScript` 的脚本（不带参数）。 */
function buildScript(fn) {
  return '(' + fn.toString() + ')()'
}

/** 带一个 JSON 参数（写回要用它传快照）。 */
function buildScriptWithArgs(fn, arg) {
  return '(' + fn.toString() + ')(' + JSON.stringify(arg ?? {}) + ')'
}

/**
 * 在页面里读会话（**只读**，不写页面）。
 *
 * 上限在脚本里就生效：超出的条目不会进入返回值，只会在 `dropped` 里记数——
 * 也就是说它们**连序列化的机会都没有**，不会把命令通道撑爆。
 */
function captureInPage() {
  const COOKIE_MAX = 200
  const STORAGE_MAX = 300
  const VALUE_MAX = 8 * 1024
  const dropped = { cookie: 0, storage: 0 }
  const kept = []
  let cookieTotal = 0
  const pairs = String(document.cookie || '').split(';')
  for (let i = 0; i < pairs.length; i++) {
    const pair = String(pairs[i]).trim()
    if (!pair) continue
    cookieTotal += 1
    const at = pair.indexOf('=')
    const value = at > 0 ? pair.slice(at + 1) : ''
    if (at <= 0 || value.length > VALUE_MAX || kept.length >= COOKIE_MAX) {
      dropped.cookie += 1
      continue
    }
    kept.push(pair)
  }

  const storage = {}
  let storageTotal = 0
  let keys = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key !== null) keys.push(key)
    }
  } catch (error) {
    return {
      ok: false,
      reason: 'localStorage 读不出来：' + String((error && error.message) || error),
      host: String(location.host || ''),
      url: String(location.href || ''),
      dropped: dropped,
    }
  }
  for (let i = 0; i < keys.length; i++) {
    storageTotal += 1
    let value = ''
    try {
      const stored = localStorage.getItem(keys[i])
      value = stored === null ? '' : String(stored)
    } catch (error) {
      dropped.storage += 1
      continue
    }
    if (value.length > VALUE_MAX || Object.keys(storage).length >= STORAGE_MAX) {
      dropped.storage += 1
      continue
    }
    storage[keys[i]] = value
  }

  return {
    ok: true,
    host: String(location.host || ''),
    url: String(location.href || ''),
    cookie: kept.join('; '),
    cookieCount: kept.length,
    cookieTotal: cookieTotal,
    storage: storage,
    storageCount: Object.keys(storage).length,
    storageTotal: storageTotal,
    dropped: dropped,
  }
}

/**
 * 在页面里把快照写回去（**只写 cookie 与 localStorage**，不点按钮、不提交、不改 DOM）。
 *
 * `document.cookie` 里**已有的同名 cookie 跳过**（那是站点自己刚设的，比旧快照新）；
 * 写入用 `path=/; max-age=…`：会话 cookie 不写 max-age 的话，重开仍会丢。
 */
function restoreInPage(payload) {
  const COOKIE_MAX = 200
  const STORAGE_MAX = 300
  const VALUE_MAX = 8 * 1024
  const MAX_AGE = 2592000 // 30 天
  const out = {
    ok: true,
    host: String(location.host || ''),
    url: String(location.href || ''),
    cookie: { written: 0, skipped: 0, dropped: 0, names: [] },
    storage: { written: 0, skipped: 0, dropped: 0, keys: [] },
  }

  const existing = {}
  const current = String(document.cookie || '').split(';')
  for (let i = 0; i < current.length; i++) {
    const pair = String(current[i]).trim()
    const at = pair.indexOf('=')
    if (at > 0) existing[pair.slice(0, at).trim()] = true
  }

  const pairs = String((payload && payload.cookie) || '').split(';')
  let handled = 0
  for (let i = 0; i < pairs.length; i++) {
    const pair = String(pairs[i]).trim()
    if (!pair) continue
    const at = pair.indexOf('=')
    const name = at > 0 ? pair.slice(0, at).trim() : ''
    const value = at > 0 ? pair.slice(at + 1) : ''
    if (!name || value.length > VALUE_MAX || handled >= COOKIE_MAX) {
      out.cookie.dropped += 1
      continue
    }
    handled += 1
    if (existing[name]) {
      out.cookie.skipped += 1
      continue
    }
    try {
      document.cookie = name + '=' + value + '; path=/; max-age=' + MAX_AGE
      out.cookie.written += 1
      if (out.cookie.names.length < 20) out.cookie.names.push(name)
    } catch (error) {
      out.cookie.dropped += 1
    }
  }

  const storage = payload && payload.storage && typeof payload.storage === 'object' ? payload.storage : {}
  const keys = Object.keys(storage)
  for (let i = 0; i < keys.length; i++) {
    if (i >= STORAGE_MAX) {
      out.storage.dropped += keys.length - i
      break
    }
    const key = String(keys[i])
    const value = storage[keys[i]]
    if (typeof value !== 'string' || value.length > VALUE_MAX) {
      out.storage.dropped += 1
      continue
    }
    try {
      localStorage.setItem(key, value)
      out.storage.written += 1
      if (out.storage.keys.length < 20) out.storage.keys.push(key)
    } catch (error) {
      out.storage.dropped += 1
    }
  }

  return out
}

/** 从 `eval` 的回包里取出页面脚本的返回值（客户端把它包在 `value.value` 里）。 */
function unwrap(outcome) {
  const raw = outcome?.value?.value
  return raw && typeof raw === 'object' ? raw : null
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 一个地址的**站点根**：`https://chat.deepseek.com/sign_in` → `https://chat.deepseek.com/`。
 *
 * 只在 http / https 上成立；空白页、`file:`、读不出来的地址回空串（调用方据此判断"没法导航"）。
 * 为什么按 origin 而不是"当前 path 的上一级"：写回发生在登录页（`/sign_in`）上，
 * 上一级还是登录页自己；站点根才是 SPA 会按登录态重新分流的入口。
 *
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function siteRootUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? ''))
    if (!['http:', 'https:'].includes(parsed.protocol)) return ''
    return `${parsed.origin}/`
  } catch {
    return ''
  }
}

/**
 * 抓当前页的会话。
 *
 * @param {{hub: object, waitMs?: number}} target 命令通道（`hub`）与本次等待上限
 * @returns {Promise<{ok: boolean, host?: string, url?: string, cookie?: string, cookieCount?: number,
 *   cookieTotal?: number, storage?: Record<string,string>, storageCount?: number, storageTotal?: number,
 *   dropped?: {cookie:number, storage:number}, reason?: string}>}
 */
export async function captureSession(target) {
  const hub = target?.hub
  const waitMs = Number.isFinite(target?.waitMs) ? Math.max(1, Number(target.waitMs)) : SESSION_BUDGET_MS
  if (!hub || typeof hub.enqueue !== 'function') {
    return { ok: false, reason: '没有命令通道（hub），抓不了会话：内嵌浏览器这一侧没连上' }
  }
  const outcome = await runPageCommand(hub, 'eval', { code: buildScript(captureInPage) }, waitMs)
  if (outcome.failed === true) return { ok: false, reason: outcome.summary }

  const value = unwrap(outcome)
  if (!value) return { ok: false, reason: '页面脚本没有返回值（客户端回包里没有 value）' }
  if (value.ok !== true) return { ok: false, reason: String(value.reason || '页面脚本自己报告失败') }

  return {
    ok: true,
    host: String(value.host ?? ''),
    url: String(value.url ?? ''),
    cookie: String(value.cookie ?? ''),
    cookieCount: Number(value.cookieCount ?? 0),
    cookieTotal: Number(value.cookieTotal ?? 0),
    storage: value.storage && typeof value.storage === 'object' ? value.storage : {},
    storageCount: Number(value.storageCount ?? 0),
    storageTotal: Number(value.storageTotal ?? 0),
    dropped: {
      cookie: Number(value.dropped?.cookie ?? 0),
      storage: Number(value.dropped?.storage ?? 0),
    },
  }
}

/**
 * 把快照写回当前页，然后**导航到站点根**（0.12.3；让 SPA 按写回来的 cookie / storage 重新认人）。
 *
 * 导航走 `open`：客户端没有 `reload` 命令，而 `open` 在已有页上是"重新 loadURL 这个地址"且
 * **等 `did-finish-load`**（`client.js` 的 `loadUrl`，内部 20 秒上限；这里给 45 秒）。
 *
 * 0.12.2 及以前是"刷新当前地址"——在 `/sign_in` 上刷新，等于又给登录页一次机会把写回的 token 清掉。
 *
 * @param {{hub: object, waitMs?: number, refresh?: boolean, navigateTo?: string}} target
 *   `refresh: false` = 只写回不导航；`navigateTo` = 显式指定导航目标（不给就用站点根）
 * @param {{host?: string, cookie?: string, storage?: Record<string,string>}} snapshot
 * @returns {Promise<object>} `{ok, host, wrote:{cookie,storage}, refreshed, url, navigatedTo, title, reason}`
 */
export async function restoreSession(target, snapshot) {
  const hub = target?.hub
  const waitMs = Number.isFinite(target?.waitMs) ? Math.max(1, Number(target.waitMs)) : SESSION_BUDGET_MS
  if (!hub || typeof hub.enqueue !== 'function') {
    return { ok: false, refreshed: false, reason: '没有命令通道（hub），恢复不了会话：内嵌浏览器这一侧没连上' }
  }

  // 先读当前页：写 cookie 必须写在**同一个 host** 上（写错站点既没用，也是在污染别人的会话）
  const state = await runPageCommand(hub, 'state', {}, Math.min(waitMs, 10_000))
  const currentUrl = state.failed === true ? '' : String(state.value?.url ?? '')
  let currentHost = ''
  try { currentHost = currentUrl ? new URL(currentUrl).host.toLowerCase() : '' } catch { currentHost = '' }
  const wantedHost = String(snapshot?.host ?? '').toLowerCase()
  if (wantedHost && currentHost && currentHost !== wantedHost) {
    return {
      ok: false,
      refreshed: false,
      reason: `当前页是 ${currentHost}，快照是 ${wantedHost}：host 不一致，没写回（先 page_open 打开这个站）`,
    }
  }

  const code = buildScriptWithArgs(restoreInPage, {
    cookie: snapshot?.cookie ?? '',
    storage: snapshot?.storage ?? {},
  })
  const outcome = await runPageCommand(hub, 'eval', { code }, waitMs)
  if (outcome.failed === true) return { ok: false, refreshed: false, reason: outcome.summary }
  const wrote = unwrap(outcome)
  if (!wrote) return { ok: false, refreshed: false, reason: '写回脚本没有返回值（客户端回包里没有 value）' }

  const result = {
    ok: true,
    host: String(wrote.host ?? currentHost),
    url: currentUrl,
    previousUrl: currentUrl,
    wrote: {
      cookie: wrote.cookie ?? {},
      storage: wrote.storage ?? {},
    },
    refreshed: false,
    navigatedTo: '',
    reason: '',
  }

  if (target?.refresh === false) return result
  if (!currentUrl) return { ...result, reason: '写回完成，但当前没有地址（空白页）可导航' }

  // 0.12.3：目标是**站点根**，不是当前（往往是 `/sign_in`）这个地址
  const targetUrl = asText(target?.navigateTo) || siteRootUrl(currentUrl)
  if (!targetUrl) return { ...result, reason: '写回完成，但当前地址读不出 origin（不是 http/https 页）：没法导航到站点根' }

  const opened = await runPageCommand(hub, 'open', { url: targetUrl, newTab: false }, REFRESH_WAIT_MS)
  if (opened.failed === true) {
    return { ...result, refreshed: false, navigatedTo: targetUrl, reason: `写回完成，但导航到 ${targetUrl} 失败：${opened.summary}` }
  }
  const landedUrl = String(opened.value?.url ?? targetUrl)
  return {
    ...result,
    refreshed: true,
    url: landedUrl,
    navigatedTo: landedUrl,
    title: String(opened.value?.title ?? ''),
  }
}
