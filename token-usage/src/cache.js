/**
 * 索引缓存：把"扫一遍所有会话日志"的结果落到 `<DSH_HOME>/token-usage/index.json`，
 * 之后按 `{size, mtimeMs}` 做增量——文件没变就直接复用上次解析出来的记录。
 *
 * 为什么必须有这一层：全量解压 + 解析本机 431 个日志（136.8 MB）实测 **5.9 秒**。
 * 每次请求都重扫，宿主会被卡住；有了缓存，第二次启动只读一个 JSON。
 *
 * 三条纪律：
 * 1. **缓存落在 `%DSH_HOME%\token-usage\`，不落插件目录**（插件目录是源码，可能只读）。
 * 2. **坏文件只记 warning**：缓存读到坏 JSON 就当"没有缓存"重扫，绝不整体失败。
 * 3. **写盘是原子的**：先写 `index.json.tmp` 再 rename，避免半个 JSON 被下次读到。
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseSessionBuffer, scanSessionsDetailed } from './collector.js'
import { windowStartMs } from './summary.js'

/** 缓存格式版本：**字段布局一变就加一**，旧版本会被当作没有缓存重新扫。 */
export const INDEX_VERSION = 2

/** 一条记录在磁盘上的数组布局（顺序即含义）。用数组是为了把 index.json 压小。 */
const FIELDS = ['at', 'provider', 'model', 'input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'messageId']

/** `<DSH_HOME>/token-usage/index.json`。 */
export function indexPath(dshHome) {
  return join(dshHome, 'token-usage', 'index.json')
}

/**
 * 读缓存（同步、容错）。
 *
 * @param {string} dshHome
 * @returns {{ ok:boolean, index:object|null, problem:string|null, bytes:number }}
 */
export function readCache(dshHome) {
  const file = indexPath(dshHome)
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    // 没有缓存是**正常状态**（第一次跑），不是错误。
    const missing = error?.code === 'ENOENT'
    return { ok: false, index: null, problem: missing ? null : `读不了缓存：${error?.code ?? error}`, bytes: 0 }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { ok: false, index: null, problem: `缓存不是合法 JSON（将重扫）：${String(error?.message ?? error)}`, bytes: raw.length }
  }
  if (!parsed || parsed.version !== INDEX_VERSION) {
    return { ok: false, index: null, problem: `缓存版本不符（${String(parsed?.version)} ≠ ${INDEX_VERSION}，将重扫）`, bytes: raw.length }
  }
  try {
    return { ok: true, index: inflate(parsed), problem: null, bytes: raw.length }
  } catch (error) {
    return { ok: false, index: null, problem: `缓存结构不对（将重扫）：${String(error?.message ?? error)}`, bytes: raw.length }
  }
}

/**
 * 写缓存（原子）。写不进去只回报问题，不抛——缓存失败不该让功能失败。
 *
 * @param {string} dshHome
 * @param {object} index `loadIndex()` 的返回值
 * @returns {{ ok:boolean, file:string, bytes:number, problem:string|null }}
 */
export function writeCache(dshHome, index) {
  const file = indexPath(dshHome)
  const tmp = `${file}.tmp`
  const payload = deflate(index)
  let raw
  try {
    raw = JSON.stringify(payload)
  } catch (error) {
    return { ok: false, file, bytes: 0, problem: `缓存无法序列化：${String(error?.message ?? error)}` }
  }
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, raw, 'utf8')
    renameSync(tmp, file)
    return { ok: true, file, bytes: raw.length, problem: null }
  } catch (error) {
    // 清掉可能残留的半个临时文件，别在 DSH_HOME 里留垃圾。
    try {
      unlinkSync(tmp)
    } catch {
      // 忽略：临时文件本来就可能不存在。
    }
    return { ok: false, file, bytes: raw.length, problem: `写不了缓存：${String(error?.message ?? error)}` }
  }
}

/**
 * 建（或刷新）索引：能复用就复用，变了就重解那一个文件。
 *
 * @param {{
 *   dshHome: string, root: string, retentionMonths?: number,
 *   includeSubagentSessions?: boolean, signal?: AbortSignal|null,
 *   onWarning?: ((message:string)=>void)|null, force?: boolean,
 * }} options
 * @returns {Promise<{
 *   ok:boolean, generatedAt:string, windowStartMs:number, retentionMonths:number,
 *   files:Record<string, {size:number, mtimeMs:number, sessionId:string|null, depth:number,
 *                         createdAt:number|null, records:Array<object>}>,
 *   records:Array<object>,
 *   stats:object, cache:{ ok:boolean, file:string, bytes:number, problem:string|null },
 * }>}
 */
export async function loadIndex(options = {}) {
  const dshHome = options.dshHome
  if (!dshHome) throw new TypeError('loadIndex: dshHome is required')
  const root = options.root
  if (!root) throw new TypeError('loadIndex: root is required')
  const retentionMonths = clampMonths(options.retentionMonths)
  const windowStart = windowStartMs(retentionMonths)
  const warnings = []
  const onWarning = (message) => {
    if (warnings.length < 50) warnings.push(message)
    if (typeof options.onWarning === 'function') options.onWarning(message)
  }

  const previous = options.force ? { ok: false, index: null, problem: '强制重扫' } : readCache(dshHome)
  if (previous.problem) onWarning(`缓存：${previous.problem}`)
  // 保留期变长时旧缓存被裁过，不能复用（否则"改大保留期"永远看不到更早的数据）。
  const reusable = previous.ok && Number(previous.index.retentionMonths) >= retentionMonths ? previous.index : null
  if (previous.ok && !reusable) onWarning('缓存：保留期比上次更大，旧记录已被裁剪过，本次全量重扫')

  const previousFiles = reusable?.files ?? {}
  const parsed = await scanSessionsDetailed({
    root,
    includeSubagentSessions: true, // 子智能体会话也要进缓存：includeSubagentSessions 在聚合时才过滤
    signal: options.signal ?? null,
    onWarning,
    // 文件没变（size + mtimeMs 都一样）就直接用上次的记录，省掉解压与解析。
    parseFile: async (file) => {
      const hit = previousFiles[file.rel]
      if (hit && Number(hit.size) === file.size && Number(hit.mtimeMs) === file.mtimeMs) {
        return { ...hit, rel: file.rel, size: file.size, mtimeMs: file.mtimeMs, reused: true }
      }
      const buffer = await readFile(file.full)
      const result = parseSessionBuffer(buffer, { sessionIdHint: file.dirName })
      return { ...result, rel: file.rel, size: file.size, mtimeMs: file.mtimeMs, reused: false }
    },
  })

  // 组装新的缓存表；顺手裁掉窗口外的记录（retentionMonths 生效的地方就是这里）。
  const files = {}
  let keptRecords = 0
  let dropped = 0
  for (const file of parsed.files) {
    const records = []
    for (const record of file.records) {
      if (Number(record.at) < windowStart) {
        dropped += 1
        continue
      }
      records.push(record)
    }
    keptRecords += records.length
    files[file.rel] = {
      size: file.size,
      mtimeMs: file.mtimeMs,
      sessionId: file.sessionId,
      createdAt: file.createdAt,
      depth: file.depth,
      records,
    }
  }

  const generatedAt = new Date().toISOString()
  const index = {
    version: INDEX_VERSION,
    generatedAt,
    root,
    retentionMonths,
    windowStartMs: windowStart,
    files,
    records: [],
    stats: {
      ...parsed.stats,
      keptRecords,
      droppedByRetention: dropped,
      warnings,
    },
    cache: { ok: false, file: indexPath(dshHome), bytes: 0, problem: null },
  }
  index.records = flatten(index)
  index.cache = writeCache(dshHome, index)
  return index
}

/** 把每个文件的记录摊平成一条数组（每条带上 sessionId 与 depth，聚合时不用再查表）。 */
export function flatten(index) {
  const out = []
  for (const [rel, entry] of Object.entries(index.files ?? {})) {
    for (const record of entry.records ?? []) {
      out.push({ ...record, sessionId: entry.sessionId ?? rel, depth: Number(entry.depth) || 0 })
    }
  }
  return out
}

/** 内存里的索引 → 落盘形状（记录压成数组）。 */
function deflate(index) {
  const files = {}
  for (const [rel, entry] of Object.entries(index.files ?? {})) {
    files[rel] = {
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      sessionId: entry.sessionId,
      createdAt: entry.createdAt,
      depth: entry.depth,
      records: (entry.records ?? []).map((record) => FIELDS.map((field) => record[field] ?? null)),
    }
  }
  return {
    version: INDEX_VERSION,
    generatedAt: index.generatedAt,
    root: index.root,
    retentionMonths: index.retentionMonths,
    windowStartMs: index.windowStartMs,
    fields: FIELDS,
    files,
  }
}

/** 落盘形状 → 内存形状。布局对不上就抛（由 `readCache` 兜成"没有缓存"）。 */
function inflate(payload) {
  const files = {}
  for (const [rel, entry] of Object.entries(payload.files ?? {})) {
    const records = (entry.records ?? []).map((row) => {
      if (!Array.isArray(row)) throw new TypeError(`记录不是数组：${rel}`)
      const record = {}
      for (let index = 0; index < FIELDS.length; index += 1) record[FIELDS[index]] = row[index] ?? null
      return record
    })
    files[rel] = {
      size: Number(entry.size) || 0,
      mtimeMs: Number(entry.mtimeMs) || 0,
      sessionId: entry.sessionId ?? null,
      createdAt: entry.createdAt ?? null,
      depth: Number(entry.depth) || 0,
      records,
    }
  }
  const index = {
    version: payload.version,
    generatedAt: payload.generatedAt ?? null,
    root: payload.root ?? null,
    retentionMonths: Number(payload.retentionMonths) || 0,
    windowStartMs: Number(payload.windowStartMs) || 0,
    files,
    records: [],
    stats: null,
    cache: { ok: true, file: null, bytes: 0, problem: null },
  }
  index.records = flatten(index)
  return index
}

function clampMonths(value) {
  const months = Number(value)
  if (!Number.isFinite(months)) return 3
  return Math.min(Math.max(Math.floor(months), 1), 3)
}
