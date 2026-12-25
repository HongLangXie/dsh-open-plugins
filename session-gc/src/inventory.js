/**
 * 会话清单：把磁盘上的会话、注册表里的归档集合、投影缓存里的标题合并成一行一条。
 *
 * ## 三个数据源，各自负责一件事
 *
 * | 源 | 提供什么 | 缺了会怎样 |
 * | :--- | :--- | :--- |
 * | `sessions/<工作区>/<id>/session.v4.jsonl.zstd` | 存在性、体积、**最后写入时间** | 没有它就没有可删的对象 |
 * | `storages/workspace.json` 的 `global.archivedSessionIds` | **哪些是已归档** | 读不到时归档状态为 `null`（未知），**不能当成"未归档"** |
 * | `storages/session_projcache/sessions/<id>.json` | 标题、`createdAt`、cwd | 只是显示用的，缺了退化成 id |
 *
 * ## 为什么"归档状态未知"必须单独一个值
 *
 * `archivedSessionIds` 读不到时，把它当成"没归档"会让**全部会话**看起来都可删；
 * 当成"都归档了"又会让不该删的进候选。两种都错。所以用 `null` 表示未知，
 * 而所有删除路径都**只接受 `archived === true`**（见 `retention.js`）。
 *
 * ## 会话目录名有两种形态
 *
 * 实测：`sessions/<工作区>/` 下既有 `session-<uuid>` 也有裸 `<uuid>`（本机 1596 裸 + 197 带前缀）。
 * 所以 id 一律**规整成带 `session-` 前缀**再对外，目录名保留原样用来拼路径。
 */
import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'
import path from 'node:path'

import { projectionCacheDir, sessionsRoot, workspaceRegistryFile } from './home.js'

/** DSH 的会话 id 前缀。 */
const SESSION_PREFIX = 'session-'

/** 一次最多读这么多条投影缓存（防止极端情况下把几万个 JSON 全读进内存）。 */
const MAX_PROJECTION_READS = 4000

/**
 * 读会话头时先读这么多字节试解。
 *
 * 会话文件是**多帧 zstd**，第一帧就是会话头（实测很小）；只读前 64 KB 解第一帧
 * 比整文件解压快约 7 倍（1867 个会话：375ms vs 2742ms），且实测 0 次回退。
 * 解不出来（头特别大）再退回整文件读，不影响正确性。
 */
const HEADER_PROBE_BYTES = 65536

const text = (value) => String(value ?? '').trim()

function describeCause(cause) {
  const name = cause?.name ?? 'Error'
  const message = cause?.message ?? String(cause)
  return `${name}: ${message}`
}

/**
 * 把任意形态的 id 规整成 `session-<uuid>`。
 *
 * 已经是带前缀的保持不动；裸 uuid 补前缀。空值返回 `''`。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSessionId(value) {
  const id = text(value)
  if (id === '') return ''
  return id.startsWith(SESSION_PREFIX) ? id : `${SESSION_PREFIX}${id}`
}

/**
 * 读一个会话的头（第一帧的 JSON）。
 *
 * 返回的字段里 `parentSession` / `origin` / `delegationDepth` 是**家族关系**的来源：
 * 实测本机 1863 个会话里 1664 个有 `parentSession`（89%），子会话合计 523 MB。
 * 不读它就会"删父留子"，制造孤儿。
 *
 * 读不到（文件坏、格式不认识）返回 `null` —— 调用方必须把它当成"关系未知"，
 * 而不是"没有父会话"。
 *
 * @param {string} logFile
 * @returns {Promise<object|null>}
 */
export async function readSessionHeader(logFile) {
  let handle = null
  try {
    handle = await openSync(logFile, 'r')
    const probe = Buffer.alloc(HEADER_PROBE_BYTES)
    const read = readSync(handle, probe, 0, HEADER_PROBE_BYTES, 0)
    try {
      const text = zstdDecompressSync(probe.subarray(0, read)).toString('utf8')
      return JSON.parse(text.split('\n')[0])
    } catch {
      // 头超过探测窗口：退回整文件读（慢，但只在少数会话上发生）。
      const info = await stat(logFile)
      const all = Buffer.alloc(info.size)
      readSync(handle, all, 0, info.size, 0)
      const text = zstdDecompressSync(all).toString('utf8')
      return JSON.parse(text.split('\n')[0])
    }
  } catch {
    return null
  } finally {
    if (handle !== null) {
      try {
        closeSync(handle)
      } catch {
        // 句柄关不掉不影响已经读到的内容。
      }
    }
  }
}

/**
 * 从会话头里取家族字段。
 * @param {object|null} header
 * @returns {{parentSession:string|null, origin:string|null, delegationDepth:number|null}}
 */
export function familyOf(header) {
  const parent = text(header?.parentSession)
  const origin = text(header?.origin)
  const depth = Number(header?.delegationDepth)
  return {
    parentSession: parent === '' ? null : normalizeSessionId(parent),
    origin: origin === '' ? null : origin,
    delegationDepth: Number.isFinite(depth) ? depth : null,
  }
}

/**
 * 把一条会话的家族关系整理成"整族删除"要用的结构。
 *
 * ## 为什么必须整族处理
 *
 * 实测本机：89 个父会话（其中 75 个已归档）名下挂着 1664 个子会话（523 MB），
 * 而子会话里**只有 6 个被标记归档**。如果按"只删已归档的"来，删掉父会话就会留下
 * 1664 个找不到父的孤儿 —— 文件还在盘上，界面上再也看不出它们属于谁。
 *
 * 这正是第三方插件 `@was35/dsh-reclaim` 在 `lib/family.js` 里写明要避免的那种状态，
 * 也是 `better-dsh-session-deletetool` 做家族树的原因。
 *
 * @param {object[]} sessions `listSessions()` 的结果
 * @returns {Map<string, {root:string, ids:string[], byId:Map<string,object>}>}
 */
export function buildFamilies(sessions) {
  const byId = new Map()
  for (const session of Array.isArray(sessions) ? sessions : []) {
    byId.set(normalizeSessionId(session.id), session)
  }

  /** 往上找到这条会话的根（父会话不存在时，它自己就是根）。 */
  const rootOf = (id, seen = new Set()) => {
    if (seen.has(id)) return id
    seen.add(id)
    const session = byId.get(id)
    const parent = session?.parentSession ? normalizeSessionId(session.parentSession) : null
    if (parent === null || !byId.has(parent)) return id
    return rootOf(parent, seen)
  }

  const families = new Map()
  for (const id of byId.keys()) {
    const root = rootOf(id)
    if (!families.has(root)) families.set(root, { root, ids: [], byId })
    families.get(root).ids.push(id)
  }

  // 按深度倒序（深的先删）：删父之前先把子清掉，中途失败也不会留下"父没了子还在"。
  for (const family of families.values()) {
    family.ids.sort((left, right) => {
      const dl = Number(byId.get(left)?.delegationDepth ?? 0)
      const dr = Number(byId.get(right)?.delegationDepth ?? 0)
      if (dr !== dl) return dr - dl
      return String(left).localeCompare(String(right))
    })
  }
  return families
}

/**
 * 给定要删的会话，展开成"整族"：加上它的全部子孙。
 *
 * 只往下展开，**不往上带父会话** —— 删一个子会话不该顺手把父会话也删了。
 *
 * @param {object[]} sessions
 * @param {string[]} targets 用户/档位选中的会话 id
 * @returns {{toDelete:string[], expanded:string[], familyOfTarget:Map<string,string[]>}}
 */
export function expandFamilies(sessions, targets) {
  const list = Array.isArray(sessions) ? sessions : []
  const byId = new Map()
  const childrenOf = new Map()
  for (const session of list) {
    const id = normalizeSessionId(session.id)
    byId.set(id, session)
    const parent = session.parentSession ? normalizeSessionId(session.parentSession) : null
    if (parent === null) continue
    if (!childrenOf.has(parent)) childrenOf.set(parent, [])
    childrenOf.get(parent).push(id)
  }

  const toDelete = []
  const expanded = []
  const familyOfTarget = new Map()

  for (const rawTarget of Array.isArray(targets) ? targets : []) {
    const target = normalizeSessionId(rawTarget)
    if (target === '' || !byId.has(target)) continue
    const stack = [target]
    const seen = new Set()
    const members = []
    while (stack.length > 0) {
      const current = stack.pop()
      if (seen.has(current)) continue
      seen.add(current)
      members.push(current)
      for (const child of childrenOf.get(current) ?? []) stack.push(child)
    }
    familyOfTarget.set(target, members)
    for (const member of members) {
      if (!toDelete.includes(member)) toDelete.push(member)
      if (member !== target) expanded.push(member)
    }
  }

  return { toDelete, expanded, familyOfTarget }
}

/**
 * 会话 id 反查 `%TEMP%` 下 spill 目录名用的短哈希。
 *
 * **实测结论**：`dsh-spill-<rand>/session-<12hex>/` 里的 12 位是
 * `sha256(去掉 session- 前缀的 uuid)` 的前 12 位 —— 用 1846 个真实会话 id 验证，
 * sha256 命中 127 个，md5/sha1 全部 0 命中。
 *
 * @param {string} sessionId 形态任意的会话 id
 * @returns {string} 形如 `session-1a2b3c4d5e6f`
 */
export function spillKeyOf(sessionId) {
  const bare = normalizeSessionId(sessionId).slice(SESSION_PREFIX.length)
  if (bare === '') return ''
  return `${SESSION_PREFIX}${createHash('sha256').update(bare, 'utf8').digest('hex').slice(0, 12)}`
}

/**
 * 读 `workspace.json` 里的归档集合。
 *
 * 返回 `ok:false` 时调用方必须把归档状态当**未知**，不是"没归档"。
 * @param {string} dshHome
 * @returns {Promise<{ok:boolean, ids:Set<string>, pinned:Set<string>, reason:string|null}>}
 */
export async function readArchiveSet(dshHome) {
  const file = workspaceRegistryFile(dshHome)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (cause) {
    return { ok: false, ids: new Set(), pinned: new Set(), reason: `读不到 ${file}：${describeCause(cause)}` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    return { ok: false, ids: new Set(), pinned: new Set(), reason: `${file} 不是合法 JSON：${describeCause(cause)}` }
  }
  const global = parsed?.global
  const archived = global?.archivedSessionIds
  if (!Array.isArray(archived)) {
    return {
      ok: false,
      ids: new Set(),
      pinned: new Set(),
      reason: `${file} 的 global.archivedSessionIds 不是数组（拿到的是 ${typeof archived}），归档状态未知`,
    }
  }
  const pinned = Array.isArray(global?.pinnedSessionIds) ? global.pinnedSessionIds.map(normalizeSessionId) : []
  return {
    ok: true,
    ids: new Set(archived.map(normalizeSessionId).filter(Boolean)),
    pinned: new Set(pinned.filter(Boolean)),
    reason: null,
  }
}

/**
 * 读一条投影缓存，拿标题与创建时间。失败一律返回 `null`（显示层的事，不影响删除判定）。
 * @param {string} file
 * @returns {Promise<{title:string, createdAt:number|null, cwd:string|null}|null>}
 */
async function readProjection(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const record = parsed?.record
    const titleRow = record?.rows?.title
    const title = text(typeof titleRow === 'object' ? titleRow?.val : titleRow)
    const createdAt = Number(record?.identity?.createdAt)
    const cwd = text(record?.identity?.cwd)
    return {
      title: title || '',
      createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : null,
      cwd: cwd || null,
    }
  } catch {
    return null
  }
}

/**
 * 扫出全部会话。
 *
 * @param {string} dshHome
 * @param {{ withProjection?: boolean }} [options]
 * @returns {Promise<{ok:boolean, sessions:object[], archiveOk:boolean, reason:string|null}>}
 */
export async function listSessions(dshHome, options = {}) {
  const root = sessionsRoot(dshHome)
  const archive = await readArchiveSet(dshHome)
  const wantProjection = options.withProjection !== false
  const projectionDir = projectionCacheDir(dshHome)

  let workspaceDirs
  try {
    workspaceDirs = await readdir(root, { withFileTypes: true })
  } catch (cause) {
    return {
      ok: false,
      sessions: [],
      archiveOk: archive.ok,
      reason: `读不到会话根目录 ${root}：${describeCause(cause)}`,
    }
  }

  const sessions = []
  for (const workspaceDir of workspaceDirs) {
    if (!workspaceDir.isDirectory()) continue
    const workspacePath = path.join(root, workspaceDir.name)
    let entries
    try {
      entries = await readdir(workspacePath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dirName = entry.name
      const sessionDir = path.join(workspacePath, dirName)
      const logFile = path.join(sessionDir, 'session.v4.jsonl.zstd')
      let size = 0
      let mtimeMs = 0
      try {
        const info = await stat(logFile)
        size = info.size
        mtimeMs = info.mtimeMs
      } catch {
        // 目录在、日志文件不在：不是可删对象，跳过（不去猜它是什么）。
        continue
      }
      const id = normalizeSessionId(dirName)
      // 家族关系在会话头里（`parentSession` / `origin` / `delegationDepth`）。
      // 不读它就会"删父留子"——实测本机 1664 个子会话只靠这个字段能认出来。
      const header = await readSessionHeader(logFile)
      const family = familyOf(header)
      sessions.push({
        id,
        dirName,
        workspace: workspaceDir.name,
        dirPath: sessionDir,
        logFile,
        bytes: size,
        mtimeMs,
        ...family,
        /** `true` = 会话头读到了；`false` = 读不到（家族关系未知，不能当"没有父"）。 */
        headerOk: header !== null,
        /** true = 已归档；false = 未归档；null = 归档集合读不到（未知）。 */
        archived: archive.ok ? archive.ids.has(id) : null,
        pinned: archive.ok ? archive.pinned.has(id) : null,
      })
    }
  }

  if (wantProjection) {
    let reads = 0
    for (const session of sessions) {
      if (reads >= MAX_PROJECTION_READS) break
      reads += 1
      const cacheFile = path.join(projectionDir, `${session.dirName}.json`)
      const projection = await readProjection(cacheFile)
      if (projection !== null) {
        session.title = projection.title || session.id
        session.createdAt = projection.createdAt
        session.cwd = projection.cwd
      }
    }
  }
  for (const session of sessions) {
    session.title ??= session.id
    session.createdAt ??= null
    session.cwd ??= null
    session.parentSession ??= null
    session.origin ??= null
    session.delegationDepth ??= null
  }

  sessions.sort((left, right) => right.bytes - left.bytes)
  return { ok: true, sessions, archiveOk: archive.ok, reason: archive.reason }
}
