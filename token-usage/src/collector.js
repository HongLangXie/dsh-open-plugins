/**
 * 会话日志读取层：**纯模块**，不依赖 DSH、不依赖 typert、不认识 HTTP。
 *
 * 它只干一件事：把 `<DSH_HOME>/sessions/<工作区>/<会话>/session.v4.jsonl.zstd` 解出来，
 * 按「每次模型调用一条」的粒度抽出用量记录。字段口径与两个坑（多帧 zstd、跨会话重复）
 * 见 `docs/DATA-SOURCES.md`；这里是实现。
 *
 * 三条纪律：
 * 1. **绝不因为一个坏文件让整次扫描失败**：坏文件记 warning、跳过，其余照常。
 * 2. **解压是同步 CPU，I/O 才是并发的**：`concurrency` 只让"读文件"重叠，
 *    解压/解析仍在同一线程串行；每个文件处理完 `await` 一次，把事件循环让出去，
 *    否则 136 MB 的日志会把宿主卡住好几秒。
 * 3. **tokens 只做加法**：`input` 是未命中缓存的输入（`inputTokens` 原样），
 *    `cacheRead` 单独一栏；**不**拿 `totalTokens` 当总数（它是可选的，口径还不一）。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

/** 会话日志的文件名（**没有 .jsonl 后缀**，整份是 zstd）。 */
export const SESSION_FILE_NAME = 'session.v4.jsonl.zstd'

/** zstd 帧魔数 `28 B5 2F FD`。一份日志是很多帧**首尾相接**拼起来的，不是单帧。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 默认 I/O 并发：日志是本地磁盘，2 已经够重叠；再高只会让内存峰值变大。 */
export const DEFAULT_CONCURRENCY = 2

/** 缺模型/渠道时的占位（宁可显式写 unknown，也不要让分组键变成空串）。 */
const UNKNOWN = 'unknown'

/**
 * 把一份会话日志解成 UTF-8 文本，并**显式报告尾部是否不完整**。
 *
 * ⚠️ **必须逐帧解**：`zstdDecompressSync(buf)` 只解第一帧就停（实测 6.36 MB 的日志
 * 只解出 205 字符的第一帧，真内容 15 MB 全丢）。所以先按魔数扫帧边界，再逐帧解、拼起来。
 *
 * 压缩数据里**可能恰好出现魔数字节**，那样切出来的"帧"会解压失败——所以只有
 * "解压成功"的偏移才被当成真边界，失败的那个候选偏移直接跳过（开始位置不变）。
 *
 * **语义：能读多少算多少 + 明确标记截断**（不再整份丢弃、也不再静默少算）：
 * 日志是**追加**写的，宿主随时可能在写最后一帧时被我们看到；`zstdDecompressSync` 对
 * 不完整输入很宽容，会把"能解的那部分"交出来。所以这里照常把解出来的拼起来，
 * 再由 `isTruncatedTail()` 判断**最后一行是不是完整 JSON**——不是就说明最后一帧没写完。
 *
 * 两个信号（任一成立即 `truncated: true`）：
 *   1. **最后一行不是合法 JSON**（写了半行）——这是主判据；
 *   2. **最后一帧一个字节都解不出来**——实测小于 128 KB 的帧被截断时，Node 会直接交空
 *      Buffer（不抛错）。这时文本刚好停在某个完整行上，只看第 1 条会漏判，所以补这一条。
 *
 * @param {Buffer} buffer 整个文件的字节
 * @returns {{ text: string, truncated: boolean }} 解出的文本（多帧已拼接）+ 尾部是否不完整
 */
export function decompressSession(buffer) {
  if (!buffer || buffer.length === 0) return { text: '', truncated: false }
  const offsets = frameOffsets(buffer)
  // 扫不到魔数（例如宿主换了编码）：按单帧试一次，失败就让调用方记 warning。
  if (offsets.length === 0) {
    const text = zstdDecompressSync(buffer).toString('utf8')
    // 整份都没有魔数却解出空文本 = 这一帧没写完（和"最后一帧解出空"同理）。
    return { text, truncated: (text === '' && buffer.length > 0) || isTruncatedTail(text) }
  }
  const parts = []
  let start = offsets[0]
  for (let index = 1; index < offsets.length; index += 1) {
    const end = offsets[index]
    try {
      parts.push(zstdDecompressSync(buffer.subarray(start, end)))
      start = end
    } catch {
      // 不是真的帧边界（压缩数据里的假魔数）：忽略这个候选。
    }
  }
  let truncated = false
  try {
    const last = zstdDecompressSync(buffer.subarray(start))
    // 有压缩字节却解出 0 字节：最后一帧没写完（小于 128 KB 的帧就是这样，见上）。
    if (last.length === 0 && buffer.length - start > 0) truncated = true
    parts.push(last)
  } catch (error) {
    // 最后一帧连"宽容解"都失败：已经有内容就保留，只标记尾部不完整；
    // 一帧都解不出来（真·坏文件）才抛——"坏文件只记 warning"这条纪律靠它。
    if (parts.length === 0) throw error
    truncated = true
  }
  const text = Buffer.concat(parts).toString('utf8')
  return { text, truncated: truncated || isTruncatedTail(text) }
}

/**
 * 尾部是否不完整：日志每一行都是一个完整 JSON 事件，所以**最后一行不是合法 JSON**
 * 就说明最后一帧写到一半（空文件/纯空白不算不完整）。
 *
 * @param {string} text
 * @returns {boolean}
 */
function isTruncatedTail(text) {
  const trimmed = text.trimEnd()
  if (!trimmed) return false
  const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1).trim()
  if (!lastLine) return false
  try {
    JSON.parse(lastLine)
    return false
  } catch {
    return true
  }
}

/** 所有魔数的位置（不含验证，验证在 `decompressSession` 里做）。 */
function frameOffsets(buffer) {
  const offsets = []
  let cursor = 0
  for (;;) {
    const at = buffer.indexOf(ZSTD_MAGIC, cursor)
    if (at < 0) return offsets
    offsets.push(at)
    cursor = at + ZSTD_MAGIC.length
  }
}

/**
 * 解析一份已解压的日志文本。
 *
 * 只认两种事件（其余一概不看，尤其**不要**从 `request/header`、`model/selection`
 * 里再算一遍——那会重复计数，实测只有 `assistant/message` 带 `data.usage`）：
 *   - `type: 'session'`         → 会话身份（`id` / `createdAt` / `delegationDepth`）
 *   - `type: 'assistant/message'` → 有 `data.usage` 的就是一次真实计费调用
 *
 * @param {string} text
 * @param {{ sessionIdHint?: string|null }} [options]
 * @returns {{
 *   sessionId: string|null, createdAt: number|null, depth: number,
 *   records: Array<{at:number,model:string,provider:string,input:number,output:number,cacheRead:number,cacheWrite:number,reasoning:number,messageId:string|null}>,
 *   stats: { lines:number, badLines:number, assistantMessages:number, withUsage:number },
 * }}
 */
export function parseSessionText(text, options = {}) {
  const stats = { lines: 0, badLines: 0, assistantMessages: 0, withUsage: 0 }
  const records = []
  let sessionId = options.sessionIdHint ?? null
  let createdAt = null
  let depth = 0

  const lines = text.split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    stats.lines += 1
    let event
    try {
      event = JSON.parse(trimmed)
    } catch {
      stats.badLines += 1
      continue
    }

    if (event.type === 'session') {
      if (typeof event.id === 'string' && event.id) sessionId = event.id
      if (Number.isFinite(event.createdAt)) createdAt = Number(event.createdAt)
      // delegationDepth > 0 = 子智能体的会话（顶层的永远是 0）。这是 `includeSubagentSessions` 的判据。
      if (Number.isFinite(event.delegationDepth)) depth = Number(event.delegationDepth)
      continue
    }

    if (event.type !== 'assistant/message') continue
    stats.assistantMessages += 1
    const usage = event.data?.usage
    // 中断的那一步没有 usage（实测 15287 条 assistant/message 里 17 条如此）：跳过，不编数字。
    if (!usage || typeof usage !== 'object') continue
    stats.withUsage += 1

    const source = event.data?.message?.source ?? {}
    records.push({
      at: Number.isFinite(event.time) ? Number(event.time) : (Number.isFinite(event.data?.time) ? Number(event.data.time) : null),
      model: textOf(source.model) ?? UNKNOWN,
      provider: textOf(source.provider) ?? UNKNOWN,
      input: count(usage.inputTokens),
      output: count(usage.outputTokens),
      cacheRead: count(usage.cacheReadTokens),
      // 这两个 provider 至今都没给过 cacheWrite：照实写 0，不猜、不推算。
      cacheWrite: count(usage.cacheWriteTokens),
      reasoning: count(usage.reasoningTokens),
      messageId: textOf(event.data?.message?.id),
    })
  }

  // 记录里没有时间戳的（理论上不会发生）用 null 表示，聚合时按"最晚"处理会失真，所以直接丢掉。
  const kept = records.filter((record) => Number.isFinite(record.at) && record.at > 0)
  return { sessionId, createdAt, depth, records: kept, stats }
}

/**
 * 解析一份日志文件的字节。
 *
 * `stats.truncatedTail` 会如实带出来（`true` = 尾部不完整、只统计了完整行）；
 * `records` 仍是**所有完整行**解析出的记录，绝不因为尾部半行而整份丢弃。
 */
export function parseSessionBuffer(buffer, options = {}) {
  const { text, truncated } = decompressSession(buffer)
  const parsed = parseSessionText(text, options)
  parsed.stats.truncatedTail = truncated === true
  return parsed
}

/** 同步读并解析一个文件（测试与小脚本用；扫描走异步读，别在扫描里用它）。 */
export function parseSessionFile(fullPath, options = {}) {
  return parseSessionBuffer(readFileSync(fullPath), options)
}

/**
 * 列出所有会话日志（不打开文件，只看目录与 `stat`）。
 *
 * @param {string} root `<DSH_HOME>/sessions`
 * @returns {Array<{ full:string, rel:string, dirName:string, size:number, mtimeMs:number }>}
 */
export function listSessionFiles(root) {
  const out = []
  const walk = (dir) => {
    let names
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      const full = join(dir, name)
      let info
      try {
        info = statSync(full)
      } catch {
        continue
      }
      if (info.isDirectory()) {
        walk(full)
        continue
      }
      if (name !== SESSION_FILE_NAME) continue
      const rel = relative(root, full)
      const parts = rel.split(/[\\/]/)
      out.push({
        full,
        rel,
        dirName: parts.length >= 2 ? parts[parts.length - 2] : '',
        size: info.size,
        mtimeMs: info.mtimeMs,
      })
    }
  }
  walk(root)
  return out
}

/**
 * 会话 id 的别名：目录名有 `session-<uuid>` 与裸 `<uuid>` 两套写法，
 * 而 IM 会话的目录名把 `:` 转义成了 `~003A` 这种形式。查询时全都要认。
 *
 * @param {string} id
 * @returns {string[]} 去重后的候选名
 */
export function sessionIdAliases(id) {
  const bare = String(id ?? '').trim()
  if (!bare) return []
  const set = new Set([bare])
  if (bare.startsWith('session-')) set.add(bare.slice('session-'.length))
  else set.add(`session-${bare}`)
  set.add(escapeDirName(bare))
  if (bare.startsWith('session-')) set.add(escapeDirName(bare.slice('session-'.length)))
  return [...set].filter(Boolean)
}

/** 目录名转义：`:` → `~003A`、`@` → `~0040`（宿主就是这么存的）。 */
function escapeDirName(name) {
  return name.replace(/[:@]/g, (char) => `~${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`)
}

/**
 * 扫会话日志，抽"每次请求一条"的用量记录。
 *
 * 返回的是**记录数组**（调用方最常要的就是它）；需要每文件明细与统计时用
 * `scanSessionsDetailed()`——它多给 `files`（缓存要用）与 `stats`。
 *
 * @param {{
 *   root: string, sinceMs?: number|null, onlySessionId?: string|null,
 *   includeSubagentSessions?: boolean, concurrency?: number,
 *   signal?: AbortSignal|null, onWarning?: ((message:string)=>void)|null,
 *   parseFile?: ((file:object)=>Promise<object|null>)|null,
 * }} options
 * @returns {Promise<Array<object>>}
 */
export async function scanSessions(options = {}) {
  const detailed = await scanSessionsDetailed(options)
  return detailed.records
}

/**
 * 同 `scanSessions`，但把每文件明细与统计一起交出来（缓存层用它做增量）。
 *
 * `parseFile` 是给缓存层注入的钩子：文件没变时直接返回上一次的结果，省掉解压与解析。
 *
 * @param {object} options 见 `scanSessions`
 * @returns {Promise<{
 *   records: Array<object>,
 *   files: Array<object>,
 *   stats: { files:number, scanned:number, reused:number, parsed:number, badFiles:number,
 *            skippedByMtime:number, skippedByFilter:number, records:number, duplicates:number,
 *            warnings:string[] },
 * }>}
 */
export async function scanSessionsDetailed(options = {}) {
  const root = options.root
  if (!root) throw new TypeError('scanSessionsDetailed: root is required')
  const sinceMs = Number.isFinite(options.sinceMs) ? Number(options.sinceMs) : null
  const onlySessionId = typeof options.onlySessionId === 'string' && options.onlySessionId.trim()
    ? options.onlySessionId.trim()
    : null
  const includeSubagentSessions = options.includeSubagentSessions !== false
  const concurrency = clampConcurrency(options.concurrency)
  const signal = options.signal ?? null
  const onWarning = typeof options.onWarning === 'function' ? options.onWarning : () => {}

  const stats = {
    files: 0,
    scanned: 0,
    reused: 0,
    parsed: 0,
    badFiles: 0,
    skippedByMtime: 0,
    skippedByFilter: 0,
    records: 0,
    duplicates: 0,
    warnings: [],
  }
  const warn = (message) => {
    stats.badFiles += 0
    if (stats.warnings.length < 50) stats.warnings.push(message)
    onWarning(message)
  }

  let files = listSessionFiles(root)
  stats.files = files.length

  if (onlySessionId) {
    // 单会话快速路径：只留这个会话的目录（别名三种写法都认）。
    const aliases = new Set(sessionIdAliases(onlySessionId))
    files = files.filter((file) => aliases.has(file.dirName))
    stats.skippedByFilter = stats.files - files.length
  } else if (sinceMs !== null) {
    // 按文件 mtime 预跳过：日志是**追加**写的，mtime 一定不早于文件里最后一条事件，
    // 所以 mtime 早于窗口起点的文件，里面不可能有窗口内的记录。
    const before = files.length
    files = files.filter((file) => file.mtimeMs >= sinceMs)
    stats.skippedByMtime = before - files.length
  }

  const collected = []
  let cursor = 0
  const worker = async () => {
    for (;;) {
      if (signal?.aborted) return
      const index = cursor
      cursor += 1
      if (index >= files.length) return
      const file = files[index]
      stats.scanned += 1
      try {
        const parsed = options.parseFile
          ? await options.parseFile(file)
          : await readAndParse(file)
        if (!parsed) continue // 缓存层说"这个文件这次不用我处理"
        if (parsed.reused) stats.reused += 1
        else stats.parsed += 1
        // 尾部被截断（宿主正在写？）：记一条 warning，但**记录照常收**——能读多少算多少，
        // 整份丢掉会让"少算的那部分"连提示都没有。
        if (parsed.stats?.truncatedTail === true) {
          warn(`${file.rel}: 尾部不完整（正在写入？），已按完整行统计`)
        }
        if (parsed.depth > 0 && !includeSubagentSessions) continue
        collected.push(parsed)
      } catch (error) {
        // 坏文件只记一条 warning：读不动一个文件，不许让整次扫描失败。
        warn(`${file.rel}: ${String(error?.message ?? error)}`)
      }
      // 解析是同步 CPU，必须让出事件循环（否则 136 MB 会一次性把宿主卡住）。
      await tick()
    }
  }

  const workers = []
  for (let index = 0; index < Math.min(concurrency, Math.max(files.length, 1)); index += 1) {
    workers.push(worker())
  }
  await Promise.all(workers)

  // 按路径排序，保证同样的输入永远得到同样的顺序（去重"保留第一条"才有确定性）。
  collected.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))

  const records = []
  const perFile = []
  for (const parsed of collected) {
    const rows = []
    for (const record of parsed.records ?? []) {
      if (sinceMs !== null && record.at < sinceMs) continue
      // `depth` 跟着记录走：聚合时 `includeSubagentSessions` 就是按它过滤的
      // （depth > 0 = 子智能体的会话）。缓存按文件存一次，`cache.flatten()` 会把它贴回来。
      const row = { ...record, sessionId: parsed.sessionId ?? parsed.rel, depth: Number(parsed.depth) || 0 }
      rows.push(row)
      records.push(row)
    }
    perFile.push({
      rel: parsed.rel,
      size: parsed.size,
      mtimeMs: parsed.mtimeMs,
      sessionId: parsed.sessionId ?? null,
      createdAt: parsed.createdAt ?? null,
      depth: parsed.depth ?? 0,
      records: parsed.records ?? [],
      reused: parsed.reused === true,
    })
  }

  stats.records = records.length
  return { records, files: perFile, stats }
}

/** 读一个文件并解析（异步读，让多个文件的 I/O 重叠；解压仍在同线程串行）。 */
async function readAndParse(file) {
  const buffer = await readFile(file.full)
  const parsed = parseSessionBuffer(buffer, { sessionIdHint: file.dirName })
  return { ...parsed, rel: file.rel, size: file.size, mtimeMs: file.mtimeMs }
}

/**
 * 跨会话去重：seeded / forked 会话会把父会话的事件**复制**进自己的日志，
 * 所以全局相加会虚高（实测 15270 条里 326 条是重复的 id，约 +2.2%）。
 *
 * 判据是 `data.message.id`（uuid）。**同一条消息 id 只算一次**，保留扫描顺序里第一条。
 * 没有 id 的记录（理论上不该有）不参与去重，宁可多算也不悄悄丢掉。
 *
 * @param {Array<object>} records
 * @returns {Array<object>}
 */
export function dedupeRecords(records) {
  const seen = new Set()
  const out = []
  for (const record of records) {
    const id = record?.messageId
    if (typeof id === 'string' && id) {
      if (seen.has(id)) continue
      seen.add(id)
    }
    out.push(record)
  }
  return out
}

/** 有多少条是重复 id（给统计/自测用）。 */
export function countDuplicates(records) {
  const seen = new Set()
  let duplicates = 0
  for (const record of records) {
    const id = record?.messageId
    if (typeof id !== 'string' || !id) continue
    if (seen.has(id)) duplicates += 1
    else seen.add(id)
  }
  return duplicates
}

/** 让出事件循环（比 setTimeout 更省定时器；`setImmediate` 不阻塞 I/O）。 */
function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}

function clampConcurrency(value) {
  const size = Number(value)
  if (!Number.isFinite(size) || size < 1) return DEFAULT_CONCURRENCY
  return Math.min(Math.floor(size), 8)
}

function count(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

function textOf(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}
