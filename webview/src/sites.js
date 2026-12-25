/**
 * 站点列表（`page_sites` 的数据源）：读 **webvault 插件**的设置文件
 * `<DSH_HOME>/webvault/settings.json`，把里面的站点映射成 `{name, url, username, notes}`。
 *
 * 为什么读别人的文件而不是自己存一份：站点（登录页 / 账号 / 备注）的唯一真相在 webvault，
 * 这里再存一份就必然出现"两边不一样、不知道该信谁"。所以本插件**只读不写**，
 * 也不 import webvault 的代码（插件之间不许互相依赖，`README.md` 1.3 第 2 条）。
 *
 * 三条硬约定：
 *   1. 文件不存在 / 不是合法 JSON / 结构不符 → 返回**空数组 + 一句原因**，绝不抛错；
 *   2. 密码**永远不从设置文件读**（那里本来就没有）：只问宿主的 `credentials` 服务
 *      "这个站有没有存过密码"，答案是一个布尔值；
 *   3. 站点名是身份：对象映射用键、数组用 `site` / `name` 字段，两者都认。
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { resolveDshHome } from './home.js'

/** webvault 的工作目录名（与 `src/settings.js` 的 `WORK_DIR_NAME` 一致）。 */
export const WEBVAULT_DIR = 'webvault'

/** 凭据键前缀：webvault 把每个站的密码存成 `webvault/<site>` 一条记录。 */
export const CREDENTIAL_SCOPE = 'webvault'

/** `<DSH_HOME>/webvault/settings.json` */
export function webvaultSettingsFile(dshHome) {
  return path.join(dshHome, WEBVAULT_DIR, 'settings.json')
}

function asString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 把一条站点记录抹成固定形状：四个字段都是字符串，缺的就是空串。
 * @param {unknown} raw
 * @param {string} fallbackName 对象映射的键（记录里没写 `site` 时用它）
 */
function toSite(raw, fallbackName) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const name = asString(input.site) || asString(input.name) || fallbackName
  return {
    name,
    url: asString(input.url),
    username: asString(input.username),
    notes: asString(input.notes),
  }
}

/**
 * 读站点列表。**任何异常都变成 `reason`**，不抛。
 *
 * `sites` 在 webvault 里是**对象映射**（`{ jira: {...}, gitee: {...} }`）；
 * 数组形状也认（早期手写文件可能是数组），两种都映射成同一个数组。
 *
 * @param {string} [dshHome]
 * @returns {Promise<{sites: Array<{name:string,url:string,username:string,notes:string}>, file:string, reason:string}>}
 */
export async function readSites(dshHome = resolveDshHome()) {
  const file = webvaultSettingsFile(dshHome)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { sites: [], file, reason: `没有 ${file}（webvault 插件还没存过站点）` }
    }
    return { sites: [], file, reason: `读不出来（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { sites: [], file, reason: `不是合法 JSON：${error?.message ?? error}` }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { sites: [], file, reason: '顶层不是对象（期望 { sites: {...} }）' }
  }

  const bucket = parsed.sites
  const sites = []
  if (Array.isArray(bucket)) {
    for (const item of bucket) {
      const site = toSite(item, '')
      if (site.name) sites.push(site)
    }
  } else if (bucket && typeof bucket === 'object') {
    for (const [key, item] of Object.entries(bucket)) {
      const site = toSite(item, asString(key))
      if (site.name) sites.push(site)
    }
  } else if (bucket !== undefined && bucket !== null) {
    return { sites: [], file, reason: `sites 既不是对象也不是数组（拿到 ${typeof bucket}）` }
  }

  // 名字排序：同一份文件每次列出来的顺序都一样，人才好对照。
  sites.sort((left, right) => left.name.localeCompare(right.name))
  return { sites, file, reason: '' }
}

/**
 * 问宿主的 `credentials` 服务：这个站存过密码没有。
 *
 * 只回布尔值，**不读密码本身**——列站点不需要密码，读了就多一处泄漏面。
 * 宿主没有凭据服务时 `unavailable: true`（不是错误，是"这台机器上问不了"）。
 *
 * @param {object} ctx 插件上下文（`ctx.get('credentials')` 是软依赖）
 * @param {string} name 站点名
 * @returns {Promise<{configured:boolean, unavailable:boolean, error:string}>}
 */
export async function passwordConfigured(ctx, name) {
  const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
  if (typeof credentials?.readRecord !== 'function') {
    return { configured: false, unavailable: true, error: '' }
  }
  try {
    const record = await credentials.readRecord(`${CREDENTIAL_SCOPE}/${name}`)
    const key = typeof record?.key === 'string' ? record.key : ''
    return { configured: key.length > 0, unavailable: false, error: '' }
  } catch (error) {
    return { configured: false, unavailable: false, error: String(error?.message ?? error) }
  }
}

/**
 * `page_sites` 的完整视图：站点四字段 + 每个站"有没有密码"。
 *
 * @param {object} ctx
 * @param {string} [dshHome]
 */
export async function sitesView(ctx, dshHome = resolveDshHome()) {
  const read = await readSites(dshHome)
  const sites = []
  for (const site of read.sites) {
    const record = await passwordConfigured(ctx, site.name)
    sites.push({
      ...site,
      passwordConfigured: record.configured === true,
      passwordUnavailable: record.unavailable === true,
      passwordError: record.error,
    })
  }
  const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
  return {
    sites,
    file: read.file,
    reason: read.reason,
    credentialsAvailable: typeof credentials?.readRecord === 'function',
  }
}
