/**
 * `<DSH_HOME>/webview/sessions.json`：会话快照的**唯一**读 / 写入口（0.8.0）。
 *
 * 为什么单独一份文件而不是塞进 `library.json`：两件事的寿命完全不同——站点 / 历史是**配置**，
 * 快照是**会过期的凭据**（cookie 一失效就该丢）。混在一起会让"清站点"顺手带走会话、
 * 或"存一次会话"把别人手改的站点列表挤掉。分开之后，这份文件坏了也只影响"要不要重新登录"。
 *
 * 三条硬约定照搬 `store.js`（那里是同一套写法，别各写一套）：
 *   1. 文件不存在 → 空库；**坏 JSON / 结构不对 → 先留一份 `sessions.json.bak` 再当空库**，
 *      绝不抛错，也绝不把原文件的第一现场弄丢；
 *   2. 写盘一律**原子**（同目录临时文件 + rename）：半截文件会让下一次启动直接进"坏 JSON"分支；
 *   3. 上限由快照本身管（cookie ≤ 200 / storage ≤ 300 / 单项 ≤ 8 KB）——这里只做
 *      "再抹一遍形状"，防止有人手改文件塞进 10 MB 的 localStorage。
 *
 * 形状：`{ version: 1, sites: { "<站点名>": { host, cookie, storage, savedAt } } }`。
 * 每个站点只留**最新一份**（覆盖写）：会话是"现在的登录态"，留历史版本只会让人不知道该用哪份。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { resolveDshHome } from './home.js'
import { LIBRARY_DIR, serialized } from './store.js'

/** 快照的上限（与 `session-snapshot.js` 的页面脚本逐字同口径）。 */
export const COOKIE_MAX = 200
export const STORAGE_MAX = 300
export const VALUE_MAX = 8 * 1024

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** `<DSH_HOME>/webview/sessions.json`（与 `library.json` 同目录）。 */
export function sessionsFile(dshHome = resolveDshHome()) {
  return path.join(dshHome, LIBRARY_DIR, 'sessions.json')
}

/** 坏文件先留个底；备份本身失败**不**影响"当作空库"这条路（与 `store.js` 一致）。 */
async function backupBroken(file, reason) {
  const target = `${file}.bak`
  try {
    await writeFile(target, `${JSON.stringify({ reason, at: new Date().toISOString() })}\n`, 'utf8')
    return target
  } catch {
    return ''
  }
}

/**
 * 把一份抓到的会话抹成固定形状：`{host, cookie, storage, savedAt}`。
 * 超限的部分**丢掉并在 `dropped` 里记账**——不截断单个值（截一半的 cookie 比没有更糟）。
 *
 * @param {object} raw `captureSession` 的返回（或手改文件里的那一份）
 * @param {string} [savedAt] 落盘时间（不给就用现在）
 * @returns {{snapshot: object, dropped: {cookie:number, storage:number}}}
 */
export function normalizeSnapshot(raw, savedAt) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const dropped = { cookie: 0, storage: 0 }
  const parts = []
  for (const item of String(input.cookie ?? '').split(';')) {
    const pair = item.trim()
    if (!pair) continue
    const at = pair.indexOf('=')
    const value = at > 0 ? pair.slice(at + 1) : ''
    if (at <= 0 || value.length > VALUE_MAX || parts.length >= COOKIE_MAX) {
      dropped.cookie += 1
      continue
    }
    parts.push(pair)
  }
  const storage = {}
  let kept = 0
  const source = input.storage && typeof input.storage === 'object' ? input.storage : {}
  for (const [key, value] of Object.entries(source)) {
    const text = typeof value === 'string' ? value : ''
    if (!key || text.length > VALUE_MAX || kept >= STORAGE_MAX) {
      dropped.storage += 1
      continue
    }
    storage[key] = text
    kept += 1
  }
  return {
    snapshot: {
      host: asText(input.host),
      cookie: parts.join('; '),
      storage,
      savedAt: asText(savedAt) || new Date().toISOString(),
    },
    dropped,
  }
}

/** 快照里 cookie 的条数（读的时候现数：文件可能被人手改过）。 */
export function cookieCountOf(cookie) {
  return String(cookie ?? '').split(';').filter(function (item) { return item.trim().length > 0 }).length
}

/**
 * 读整份快照文件。**永远不抛**：读不出来给空对象 + 一句原因。
 *
 * @param {string} [dshHome]
 * @returns {Promise<{sites: Record<string, object>, version: number, file: string, reason: string}>}
 */
export async function readSessions(dshHome = resolveDshHome()) {
  const file = sessionsFile(dshHome)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { sites: {}, version: 1, file, reason: '' }
    return { sites: {}, version: 1, file, reason: `读不出来（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const backup = await backupBroken(file, `不是合法 JSON：${error?.message ?? error}`)
    return {
      sites: {},
      version: 1,
      file,
      reason: `不是合法 JSON${backup ? `（已留底 ${backup}）` : '（留底失败）'}：${error?.message ?? error}`,
    }
  }
  const bucket = parsed && typeof parsed === 'object' ? parsed.sites : null
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) {
    const backup = await backupBroken(file, 'sites 不是对象')
    return {
      sites: {},
      version: 1,
      file,
      reason: `sites 段不是对象${backup ? `（已留底 ${backup}）` : '（留底失败）'}（期望 { version:1, sites:{…} }）`,
    }
  }
  return { sites: bucket, version: 1, file, reason: '' }
}

/** 原子写：临时文件 + rename（同目录，不会退化成"先删后写"）。 */
async function writeSessionsFile(file, sites) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify({ version: 1, sites }, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

/**
 * 存一份快照（同一站点覆盖旧的）。
 *
 * @param {string} name 站点名（身份；大小写敏感——与 `sites-store` 的站点名逐字一致）
 * @param {object} captured `captureSession` 的返回
 * @param {string} [dshHome]
 * @returns {Promise<object>}
 */
export async function saveSession(name, captured, dshHome = resolveDshHome()) {
  const site = asText(name)
  if (!site) return { ok: false, reason: '缺少站点名。' }
  const { snapshot, dropped } = normalizeSnapshot(captured)
  try {
    return await serialized(async function () {
      const state = await readSessions(dshHome)
      const sites = { ...state.sites, [site]: snapshot }
      await writeSessionsFile(state.file, sites)
      return {
        ok: true,
        site,
        host: snapshot.host,
        savedAt: snapshot.savedAt,
        cookieCount: cookieCountOf(snapshot.cookie),
        storageCount: Object.keys(snapshot.storage).length,
        dropped,
        file: state.file,
        reason: state.reason,
      }
    })
  } catch (error) {
    return { ok: false, site, reason: `写不进 ${sessionsFile(dshHome)}（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }
}

/**
 * 读某个站的快照（**不排队**：只读，不该等写队列）。
 *
 * @param {string} name
 * @param {string} [dshHome]
 * @returns {Promise<{snapshot: null|object, file: string, reason: string}>}
 */
export async function readSession(name, dshHome = resolveDshHome()) {
  const state = await readSessions(dshHome)
  const site = asText(name)
  const hit = site && Object.prototype.hasOwnProperty.call(state.sites, site) ? state.sites[site] : null
  if (!hit || typeof hit !== 'object') return { snapshot: null, file: state.file, reason: state.reason }
  const normalized = normalizeSnapshot(hit, asText(hit.savedAt))
  return { snapshot: normalized.snapshot, file: state.file, reason: state.reason }
}

/**
 * 删掉某个站的快照。"本来就没有"不是错误（与站点删除同一口径）。
 *
 * @param {string} name
 * @param {string} [dshHome]
 */
export async function forgetSession(name, dshHome = resolveDshHome()) {
  const site = asText(name)
  if (!site) return { ok: false, reason: '缺少站点名。' }
  try {
    return await serialized(async function () {
      const state = await readSessions(dshHome)
      const had = Object.prototype.hasOwnProperty.call(state.sites, site)
      if (!had) return { ok: true, site, removed: false, file: state.file, reason: '' }
      const sites = { ...state.sites }
      delete sites[site]
      await writeSessionsFile(state.file, sites)
      return { ok: true, site, removed: true, file: state.file, reason: '' }
    })
  } catch (error) {
    return { ok: false, site, reason: `写不进 ${sessionsFile(dshHome)}（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }
}

/**
 * 列出所有快照的**元信息**（站点 / host / 保存时间 / 条数）。**不回任何值**：
 * cookie 就是登录凭据，列表里露出一个字节都算泄露。
 *
 * @param {string} [dshHome]
 */
export async function listSessions(dshHome = resolveDshHome()) {
  const state = await readSessions(dshHome)
  const sessions = Object.keys(state.sites).map(function (site) {
    const item = state.sites[site] && typeof state.sites[site] === 'object' ? state.sites[site] : {}
    return {
      site,
      host: asText(item.host),
      savedAt: asText(item.savedAt),
      cookieCount: cookieCountOf(item.cookie),
      storageCount: Object.keys(item.storage && typeof item.storage === 'object' ? item.storage : {}).length,
    }
  })
  sessions.sort(function (left, right) { return String(right.savedAt).localeCompare(String(left.savedAt)) })
  return { ok: true, sessions, file: state.file, reason: state.reason }
}
