/**
 * 读"投影缓存"里的子智能体目录（**只读，一律不抛**）。
 *
 * 数据源（已实测）：`<DSH_HOME>/storages/session_projcache/sessions/*.json`，一个会话一个文件。
 * 父会话里长这样（本机实测路径是 `record.rows.subagentCatalog`）：
 *
 *   "subagentCatalog": {
 *     "ver": 6, "seq": 1105,
 *     "val": {
 *       "inheritedEventCount": 0,
 *       "head": { "values": [
 *         { "version": 0, "childId": "43c580aa-…", "childCreatedAt": 1792548356515,
 *           "mode": "continuable", "label": "台账里 subagent-cleanup 全部记录" }
 *       ] }
 *     }
 *   }
 *
 * 四条注意事项（都是实测撞过的）：
 * 1. 有的会话 `val` 只有 `{ inheritedEventCount: 0 }`（没有 `head`）→ 没有条目，**不是问题**；
 * 2. 同一个 `rows` 里还有 `subagentTiming` 与 `subagent`——**本条不用它们**，
 *    名字相近但语义不同（`subagent` 是子会话自己的身份，`subagentTiming` 是时间线）；
 * 3. 文件可能很大、可能坏 JSON、可能根本没有这个键 → **一律不抛**，逐条计入 `problems`；
 * 4. 会话 id 以**文件名**为准（`<id>.json`；老版本写作 `session-<id>.json`，只在后面确实
 *    是 UUID 时才把前缀剥掉，别误伤别的命名）。
 *
 * 还有一条更硬的约束：判断"子会话目录还在吗"**只许用目录名**
 * （`<DSH_HOME>/sessions/<工作区桶>/<会话id>/`），**不读任何会话文件的内容**，
 * 不解 zstd、不看日志——那是被废弃的那套方案干的事（要求 3）。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

/** 一次最多扫多少个会话文件（有界：扫描不能把内存和时间吃光）。 */
export const DEFAULT_MAX_SESSIONS = 200

/** 单个会话文件的体积上限；超过就跳过并记一条 problem（真的有 100 MB 级的会话）。 */
export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

/** 兜底搜索的深度/节点预算（正常文件走"已知的权威路径"，用不上这一段）。 */
const SEARCH_DEPTH = 6
const SEARCH_NODES = 20_000

/** 投影缓存目录：`<DSH_HOME>/storages/session_projcache/sessions`。 */
export function projcacheDirOf(dshHome) {
  return path.join(dshHome, 'storages', 'session_projcache', 'sessions')
}

/** 会话目录根：`<DSH_HOME>/sessions`。 */
export function sessionsDirOf(dshHome) {
  return path.join(dshHome, 'sessions')
}

/** 老写法 `session-<uuid>` 的识别规则：**只有**前缀后面确实是 UUID 才剥（见文件头第 4 条）。 */
const LEGACY_SESSION_NAME = /^session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/** 一段（不含扩展名的）名字 → 规范会话 id：`session-<uuid>` 剥成 `<uuid>`，别的原样。 */
function canonicalSessionId(stem) {
  const legacy = LEGACY_SESSION_NAME.exec(stem)
  return legacy ? legacy[1] : stem
}

/** 从文件名得到会话 id（见文件头第 4 条）。 */
export function sessionIdOf(fileName) {
  return canonicalSessionId(String(fileName ?? '').replace(/\.json$/i, ''))
}

/**
 * 把**请求里**的会话 id 归一成规范 id（裸 uuid）。
 *
 * 为什么需要它：会话头部 chip 拿到的是 `session-<uuid>`（宿主的口径），而投影缓存文件名
 * 与 `sessions/` 目录名用的是裸 uuid（`sessionIdOf()` / `scanSessionDirs()` 的口径）。
 * 两端不归一，chip 就永远 `no-cache`、整枚不渲染。**归一只许走这一个函数**。
 *
 * @param {unknown} sessionId
 * @returns {string} 归一后的 id；非字符串给空串
 */
export function normalizeSessionId(sessionId) {
  return canonicalSessionId(typeof sessionId === 'string' ? sessionId.trim() : '')
}

/**
 * 同一个会话可能的两种写法：规范 id（裸 uuid）与带 `session-` 前缀的旧写法。
 *
 * 用在"拿 id 去比对名字集合"的地方（会话目录名实测两套都有：本机 397 个目录里 64 个带前缀）。
 * 只对**裸 uuid**加前缀别名——`foo` 与 `session-foo` 是两个不同的会话，
 * 不能因为"两种都试"就把它俩认成一个（与 `sessionIdOf()` 同规则）。
 *
 * @param {unknown} sessionId
 * @returns {string[]} 至少含规范 id；空 id 给空数组
 */
export function sessionIdAliases(sessionId) {
  const id = normalizeSessionId(sessionId)
  if (!id) return []
  const prefixed = `session-${id}`
  return sessionIdOf(prefixed) === id ? [id, prefixed] : [id]
}

/**
 * 读一批会话的 `subagentCatalog`。
 *
 * @param {string} dshHome
 * @param {{ maxSessions?: number, maxBytes?: number }} [options]
 * @returns {Promise<{
 *   scanned: number,                       // 真的尝试读过的文件数（含失败的）
 *   skipped: number,                       // 因为 maxSessions 没读的文件数
 *   problems: Array<{ file: string, reason: string }>,
 *   sessions: Array<{ sessionId: string, entries: Array<{ childId: string, label: string, mode: string, createdAt: number|null }>, inheritedEventCount: number }>,
 * }>}
 */
export async function readCatalogs(dshHome, options = {}) {
  const dir = projcacheDirOf(dshHome)
  const maxSessions = clampInt(options.maxSessions, DEFAULT_MAX_SESSIONS, 1, 5000)
  const maxBytes = clampInt(options.maxBytes, DEFAULT_MAX_BYTES, 256, 512 * 1024 * 1024)
  const problems = []
  const sessions = []

  const listed = await listCacheFiles(dir)
  problems.push(...listed.problems)
  if (listed.missing) return { scanned: 0, skipped: 0, problems, sessions }

  // 最近改过的先看：使用者通常关心最近用过的那些子智能体。
  listed.files.sort((left, right) => (right.mtimeMs - left.mtimeMs) || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const selected = listed.files.slice(0, maxSessions)

  for (const item of selected) {
    const outcome = await readOneCatalog(item, maxBytes)
    if (outcome.ok) sessions.push(outcome.session)
    else problems.push(outcome.problem)
  }

  return { scanned: selected.length, skipped: listed.files.length - selected.length, problems, sessions }
}

/** 列投影缓存里的会话文件（目录不存在/读不到都不抛，返回 missing 或 problems）。 */
async function listCacheFiles(dir) {
  const problems = []
  const files = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    const code = String(error?.code ?? error)
    const missing = code === 'ENOENT' || code === 'ENOTDIR'
    problems.push({ file: dir, reason: missing ? '投影缓存目录不存在（还没有会话被投影过？）' : `读不到投影缓存目录：${code}` })
    return { files, problems, missing: true }
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue
    const file = path.join(dir, entry.name)
    let info
    try {
      info = await stat(file)
    } catch (error) {
      problems.push({ file: entry.name, reason: `读不到文件信息：${String(error?.code ?? error)}` })
      continue
    }
    files.push({ name: entry.name, file, size: info.size, mtimeMs: info.mtimeMs })
  }
  return { files, problems, missing: false }
}

/** 读一个会话文件 → `{ ok: true, session }` 或 `{ ok: false, problem }`。**不抛**。 */
async function readOneCatalog(item, maxBytes) {
  if (Number.isFinite(item.size) && item.size > maxBytes) {
    return { ok: false, problem: { file: item.name, reason: `文件太大（${item.size} 字节，超过上限 ${maxBytes}），跳过` } }
  }
  let text
  try {
    text = await readFile(item.file, 'utf8')
  } catch (error) {
    return { ok: false, problem: { file: item.name, reason: `读不到：${String(error?.code ?? error)}` } }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { ok: false, problem: { file: item.name, reason: `不是合法 JSON：${oneLine(error?.message ?? error)}` } }
  }
  const catalog = findCatalog(parsed)
  return {
    ok: true,
    session: {
      sessionId: sessionIdOf(item.name),
      entries: entriesOfCatalog(catalog),
      inheritedEventCount: inheritedCountOf(catalog),
    },
  }
}

/**
 * 会话 id 的**安全字符**白名单：只允许字母、数字、`.`、`_`、`:`、`-`。
 *
 * 这是防目录穿越的**唯一依据**：文件名由 id 拼出来（`<id>.json`），拼之前必须先过这一关。
 * 分隔符（`/`、`\`）、空白、控制字符一律不在白名单里，所以 `../etc/passwd` 这类直接被拒。
 */
const SAFE_SESSION_ID = /^[A-Za-z0-9._:-]+$/

/**
 * 只读**一个会话**的子智能体目录（会话头部 chip 用：不能每次扫全库）。
 *
 * 与 `readCatalogs()` 复用**同一套解析**（`findCatalog` / `entriesOfCatalog` / `inheritedCountOf`），
 * 只是把范围从"目录里所有会话"收窄到**一个文件**：
 * `<DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json`
 * （老版本的命名是 `session-<sessionId>.json`，两种都认，见下面 candidates 的注释）。
 *
 * **两端都归一**（这是"chip 永远 no-cache"那个 bug 的修法）：入参 `session-<uuid>` 与 `<uuid>`
 * 都先归一到裸 uuid 再匹配文件；返回的 `sessionId` 是**命中的规范 id**（`sessionIdOf(文件名)` 的口径），
 * 调用方不必自己猜是哪一种写法。安全白名单只在**归一前**判（`../etc/passwd` 仍然直接拒）。
 *
 * 一律**不抛**；失败给 `ok:false` + 一个**稳定的问题码**（界面据此说"没有缓存 / 坏了 / 读不动"）：
 *   bad-session-id  id 不是安全字符（含 `../` 这类），**连文件都不试**；
 *   no-cache        这个会话还没被投影过（**两种文件名都不存在**）——不是错误，只是没有条目；
 *   too-large       文件超过 `DEFAULT_MAX_BYTES`（真的有 100 MB 级的会话文件）；
 *   read-failed     文件在但读不动（权限 / 被占用）；
 *   bad-json        不是合法 JSON（坏文件不该让 chip 炸）。
 *
 * @param {string} dshHome
 * @param {string} sessionId `session-<uuid>` 或 `<uuid>` 都行
 * @returns {Promise<{
 *   sessionId: string|null,   // 命中的**规范 id**（裸 uuid）；没命中时给归一后的请求 id
 *   entries: Array<{ childId: string, label: string, mode: string, createdAt: number|null }>,
 *   inheritedEventCount: number,
 *   ok: boolean,
 *   problem: string|null,
 * }>}
 */
export async function readCatalogFor(dshHome, sessionId) {
  const requested = typeof sessionId === 'string' ? sessionId.trim() : ''
  // 白名单**只在归一前**判：`../etc/passwd` 这类必须在这一步被拒（顺序反过来就失去了防穿越的意义）。
  if (!SAFE_SESSION_ID.test(requested)) {
    return catalogFailure(typeof sessionId === 'string' ? sessionId : null, 'bad-session-id')
  }
  // 归一后同样过一遍白名单：剥 `session-` 不会引入分隔符，但"落点不许变"这条要自己守住。
  const id = normalizeSessionId(requested)
  if (!SAFE_SESSION_ID.test(id)) return catalogFailure(id, 'bad-session-id')

  const dir = projcacheDirOf(dshHome)
  // 文件名有两种（本机实测都在：330 个 `<id>.json` + 74 个 `session-<uuid>.json`）。
  // 两种都试，但**只认"文件名归一到这个 id"的那个**——用的就是 `sessionIdOf()` 的规则
  // （`session-` 前缀只在后面确实是 UUID 时才剥），所以不会把别人的缓存误认成这个会话的。
  const candidates = [`${id}.json`, `session-${id}.json`].filter((name) => sessionIdOf(name) === id)

  let file = null
  let failure = 'no-cache'
  for (const name of candidates) {
    const target = path.join(dir, name)
    // 双保险：白名单已经排除了分隔符，这里再核一次"最后的文件名就是原样那一个"（落点不许变）。
    if (path.basename(target) !== name) return catalogFailure(id, 'bad-session-id')
    let info
    try {
      info = await stat(target)
    } catch (error) {
      const code = String(error?.code ?? error)
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      failure = 'read-failed'
      continue
    }
    if (!info.isFile()) continue
    if (Number.isFinite(info.size) && info.size > DEFAULT_MAX_BYTES) return catalogFailure(id, 'too-large')
    file = target
    break
  }
  if (!file) return catalogFailure(id, failure)

  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return catalogFailure(id, 'read-failed')
  }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return catalogFailure(id, 'bad-json')
  }

  const catalog = findCatalog(parsed)
  return {
    // 命中的文件的规范 id：不管入参是 `session-<uuid>` 还是 `<uuid>`，返回的都是同一个裸 uuid。
    sessionId: sessionIdOf(path.basename(file)),
    entries: entriesOfCatalog(catalog),
    inheritedEventCount: inheritedCountOf(catalog),
    ok: true,
    problem: null,
  }
}

/** `readCatalogFor()` 的失败形状：字段与成功时**完全一致**（调用方不必分支取字段）。 */
function catalogFailure(sessionId, problem) {
  return { sessionId, entries: [], inheritedEventCount: 0, ok: false, problem }
}

/**
 * 找 `subagentCatalog` 那条记录（`{ ver, seq, val }`）。
 *
 * 先取**已知的权威位置**（本机实测都在 `record.rows` 下；任务给的示例是顶层，
 * 所以两种都先试），都取不到才在有限深度/节点数内找同名键——形状变了不该让整个
 * 插件哑掉，但也不能无界遍历一个几十 MB 的对象。
 *
 * @param {unknown} root 解析后的会话文档
 * @returns {object|null}
 */
export function findCatalog(root) {
  const known = [root?.subagentCatalog, root?.record?.rows?.subagentCatalog, root?.rows?.subagentCatalog]
  for (const candidate of known) {
    if (candidate && typeof candidate === 'object') return candidate
  }

  let budget = SEARCH_NODES
  const queue = [[root, 0]]
  while (queue.length) {
    const [value, depth] = queue.shift()
    if (!value || typeof value !== 'object' || depth > SEARCH_DEPTH) continue
    budget -= 1
    if (budget <= 0) return null
    for (const key of Object.keys(value)) {
      const child = value[key]
      if (key === 'subagentCatalog' && child && typeof child === 'object') return child
      if (child && typeof child === 'object') queue.push([child, depth + 1])
    }
  }
  return null
}

/**
 * 从 catalog 里取出条目。
 *
 * `val.head.values` 才是个体条目；没有 `head` 就是"没有条目"（不是错误）。
 * 单个条目形状不对就跳过它——那一条不值得当成整份文件的 problem。
 *
 * @param {object|null} catalog
 * @returns {Array<{ childId: string, label: string, mode: string, createdAt: number|null }>}
 */
export function entriesOfCatalog(catalog) {
  const values = catalog?.val?.head?.values
  if (!Array.isArray(values)) return []
  const entries = []
  for (const value of values) {
    const entry = normalizeEntry(value)
    if (entry) entries.push(entry)
  }
  return entries
}

/** 一条 catalog 条目 → 本插件的口径（源字段是 `childCreatedAt`，这里叫 `createdAt`）。 */
function normalizeEntry(value) {
  if (!value || typeof value !== 'object') return null
  return {
    childId: typeof value.childId === 'string' ? value.childId : '',
    label: typeof value.label === 'string' ? value.label : '',
    mode: typeof value.mode === 'string' ? value.mode : 'unknown',
    createdAt: timestampOf(value.childCreatedAt),
  }
}

/** `val.inheritedEventCount`（没有/不合法就当 0：它只用来展示"这条目录里有继承事件"）。 */
export function inheritedCountOf(catalog) {
  const raw = catalog?.val?.inheritedEventCount
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 0
}

/**
 * 扫"会话目录名"（**只看名字，不读任何会话文件**）。
 *
 * 布局：`<DSH_HOME>/sessions/<工作区桶>/<会话id>/`（本机实测 267 个会话目录都是这个形状）。
 * 返回 `{ ids, ok }`——`ok === false` 表示连 `sessions/` 都读不到（或有桶读不动），
 * 这时"目录还在吗"是**不知道**，调用方必须据此判 unknown，绝不能顺手判成失联。
 *
 * Set 里同时放"目录原名"与"解码后的名字"：目录名是 `encodeSegment(id)`，
 * UUID 的编码形式就是它自己（所以两种都能命中），只有带特殊字符的 id 才需要解码。
 *
 * @param {string} dshHome
 * @returns {Promise<{ ids: Set<string>, ok: boolean, reason: string|null }>}
 */
export async function scanSessionDirs(dshHome) {
  const root = sessionsDirOf(dshHome)
  const ids = new Set()
  let buckets
  try {
    buckets = await readdir(root, { withFileTypes: true })
  } catch (error) {
    return { ids, ok: false, reason: `读不到会话目录：${String(error?.code ?? error)}` }
  }
  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue
    let entries
    try {
      entries = await readdir(path.join(root, bucket.name), { withFileTypes: true })
    } catch (error) {
      // 有桶读不动时结果必然是残的：宁可整轮说"不知道"，也不要凭空判出一批失联。
      return { ids, ok: false, reason: `读不到工作区桶 ${bucket.name}：${String(error?.code ?? error)}` }
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      ids.add(entry.name)
      const decoded = decodeSegment(entry.name)
      if (decoded !== entry.name) ids.add(decoded)
    }
  }
  return { ids, ok: true, reason: null }
}

/** `~XXXX` 形式的路径段解码（宿主的 `encodeSegment` 的逆运算；UUID 原样返回）。 */
export function decodeSegment(segment) {
  const text = String(segment ?? '')
  let out = ''
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '~') {
      const hex = text.slice(index + 1, index + 5)
      if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16))
        index += 4
        continue
      }
    }
    out += text[index]
  }
  return out
}

/** 时间戳字段：数字或数字字符串都认，其它给 null（禁止 undefined 进 JSON）。 */
function timestampOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return null
}

/** 夹到 `[min, max]` 的整数；不是数就用 fallback。 */
function clampInt(value, fallback, min, max) {
  const size = Number(value)
  if (!Number.isFinite(size) || size < 1) return fallback
  return Math.min(Math.max(Math.floor(size), min), max)
}

/** 把可能带换行的错误信息压成一行（写进 problems 时要短）。 */
function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
}
