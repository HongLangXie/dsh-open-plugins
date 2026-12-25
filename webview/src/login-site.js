/**
 * 读一个站的**登录信息**：站点 url / 账号 / 提示（`loginHints`），外加密码的读取入口。
 *
 * 从 `login.js` 拆出来（0.16.0）：那边加了多步状态机之后顶破单文件 600 行的硬上限，
 * 而"读站点 / 读 webvault 的提示"是纯读取、不参与编排，最适合先搬。
 *
 * 站点本身以**本插件账本的 `sites` 段**为准（`sites-store.js` 的 `readSiteForLogin`）；
 * webvault 那边只再问一次 `loginHints`（"哪个框、哪个按钮"，是人看过这个站之后写下的），
 * 拿不到就按启发式选择器走——所以这里找不到站点**不算失败**。
 */
import { readFile } from 'node:fs/promises'

import { resolveDshHome } from './home.js'
import { readSiteSecret } from './sites-store.js'
import { webvaultSettingsFile } from './sites.js'

/** 地址规范化：没写协议按 https:// 补全，只接受 http/https。 */
export function normalizeUrl(raw) {
  const typed = typeof raw === 'string' ? raw.trim() : ''
  if (!typed) return ''
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`
  try {
    const parsed = new URL(candidate)
    if (!['http:', 'https:'].includes(parsed.protocol)) return ''
    return parsed.href
  } catch {
    return ''
  }
}

/**
 * 把 webvault 的 `loginHints` 抹成字符串数组（字符串按换行 / 分号切，与 webvault 的存法一致）。
 * @param {unknown} raw
 * @returns {string[]}
 */
export function toHints(raw) {
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(/\r?\n|[；;]/) : [])
  const hints = []
  for (const item of list) {
    const hint = typeof item === 'string' ? item.trim() : ''
    if (hint && !hints.includes(hint)) hints.push(hint)
  }
  return hints
}

/**
 * 读 webvault 里某个站的登录信息（**含 `loginHints`**）。任何异常都变成 `reason`，不抛。
 *
 * @param {string} name 站点名（大小写不敏感）
 * @param {string} [dshHome]
 * @returns {Promise<{site: null|{name:string,url:string,username:string,notes:string,loginHints:string[]}, reason:string}>}
 */
export async function readLoginSite(name, dshHome = resolveDshHome()) {
  const file = webvaultSettingsFile(dshHome)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { site: null, reason: `没有 ${file}（webvault 还没存过站点）` }
    return { site: null, reason: `读不出来（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { site: null, reason: `${file} 不是合法 JSON：${error?.message ?? error}` }
  }
  const bucket = parsed && typeof parsed === 'object' ? parsed.sites : null
  const wanted = String(name ?? '').trim().toLowerCase()
  let entry = null
  let entryName = ''
  const text = function (value) { return typeof value === 'string' ? value.trim() : '' }
  if (Array.isArray(bucket)) {
    for (const item of bucket) {
      const candidateName = text(item?.site) || text(item?.name)
      if (candidateName.toLowerCase() === wanted) { entry = item; entryName = candidateName; break }
    }
  } else if (bucket && typeof bucket === 'object') {
    for (const [key, item] of Object.entries(bucket)) {
      if (text(key).toLowerCase() !== wanted) continue
      entry = item
      entryName = text(item?.site) || text(key)
      break
    }
  } else if (bucket !== undefined && bucket !== null) {
    return { site: null, reason: `webvault 的 sites 既不是对象也不是数组（拿到 ${typeof bucket}）` }
  }
  if (!entry) return { site: null, reason: `webvault 里没有站点「${name}」（先用 webvault_site_set 存一次；page_sites 可以看有哪些）` }

  const url = normalizeUrl(entry.url)
  if (!url) return { site: null, reason: `站点「${entryName}」的登录地址不可用（拿到 ${JSON.stringify(entry.url ?? '')}）` }
  return {
    site: {
      name: entryName || text(name),
      url,
      username: text(entry.username),
      notes: text(entry.notes),
      loginHints: toHints(entry.loginHints),
    },
    reason: '',
  }
}

/**
 * 从宿主凭据服务读密码（`webview/<site>` 优先、`webvault/<site>` 回退）。
 *
 * @param {object} ctx 插件上下文（`ctx.get('credentials')` 是软依赖）
 * @param {string} site
 */
export async function readLoginSecret(ctx, site) {
  return readSiteSecret(ctx, site)
}
