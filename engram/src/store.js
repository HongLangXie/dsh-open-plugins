/**
 * 记忆库的读写层。
 *
 * 三条硬规矩：
 * 1. **Markdown 是唯一真相**（`memory.md` / `pending.md` / `archive.md`），`state.json` 只是派生元数据。
 *    使用者手改 Markdown 之后，孤儿元数据在下次整合时清掉——**元数据丢了不影响记忆本身**。
 * 2. **原子写**：先写 `.tmp` 再 rename，不留半截文件。
 * 3. **revision 校验**：写入前比对磁盘上的内容哈希，不一致就拒绝覆盖（`CONFLICT`）。
 *    使用者正在编辑器里改的时候，插件不许把它冲掉。
 *
 * 读路径**绝不抛**：读不到就是空记忆，最坏结果是"这次没注入"，不是"会话挂了"。
 */
import fs from 'node:fs'
import path from 'node:path'

import { hashEntry, normalizeEntry, parseEntries, renderEntries } from './parse.js'

export const MEMORY_FILE = 'memory.md'
export const PENDING_FILE = 'pending.md'
export const ARCHIVE_FILE = 'archive.md'
export const STATE_FILE = 'state.json'

const MEMORY_TITLE = '使用者记忆（方向）'
const MEMORY_NOTE = '一行一条，只记方向不记细节。改完保存即生效，不用重启。'
const PENDING_TITLE = '待确认的记忆（未生效）'
const PENDING_NOTE = 'AI 推断出来的方向。确认后才会进 memory.md；不确认就一直待在这里。'
const ARCHIVE_TITLE = '已归档的记忆'
const ARCHIVE_NOTE = '整合时被合并掉的原文，只增不删，供事后查证。'

/** 默认权重：使用者亲口说的 1.0，AI 推断的 0.5。 */
export const WEIGHT_USER = 1
export const WEIGHT_AGENT = 0.5

/**
 * @param {object} options
 * @param {string} options.dir 记忆目录
 * @param {object} [options.io] `{ readFileSync, writeFileSync, renameSync, mkdirSync, existsSync }`，测试注入
 * @param {object} [options.logger]
 */
export function createStore({ dir, io, logger } = {}) {
  const disk = io ?? fs
  const root = String(dir ?? '')
  /** @type {{ text: string, revision: string } | null} */
  let memoryCache = null
  let warned = false

  const warnOnce = (message) => {
    if (warned) return
    warned = true
    try {
      logger?.warn?.(`engram: ${message}`)
    } catch {
      // 日志失败不影响会话。
    }
  }

  const fileOf = (name) => path.join(root, name)

  /** 读一个文件；不存在返回 `''`，其它错误返回 `null`（调用方据此区分"空"与"读不到"）。 */
  function readRaw(name) {
    try {
      return disk.readFileSync(fileOf(name), 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return ''
      warnOnce(`读取 ${name} 失败：${String(error?.message ?? error)}`)
      return null
    }
  }

  /** 原子写：`.tmp` → rename。目录不存在就先建。 */
  function writeRaw(name, text) {
    const target = fileOf(name)
    const tmp = `${target}.tmp`
    try {
      disk.mkdirSync(root, { recursive: true })
      disk.writeFileSync(tmp, text, 'utf8')
      disk.renameSync(tmp, target)
      return true
    } catch (error) {
      try {
        disk.writeFileSync(tmp, '', 'utf8')
      } catch {
        // 清理失败无所谓，下次覆盖。
      }
      warnOnce(`写入 ${name} 失败：${String(error?.message ?? error)}`)
      return false
    }
  }

  /** 读派生元数据；坏文件当"没有元数据"，不抛。 */
  function readState() {
    const raw = readRaw(STATE_FILE)
    if (!raw) return { version: 1, entries: {}, pending: {} }
    try {
      const parsed = JSON.parse(raw)
      const entries = parsed && typeof parsed.entries === 'object' && parsed.entries ? parsed.entries : {}
      const pending = parsed && typeof parsed.pending === 'object' && parsed.pending ? parsed.pending : {}
      return { version: 1, entries, pending }
    } catch {
      warnOnce('state.json 不是合法 JSON，按"没有元数据"处理（记忆本身不受影响）')
      return { version: 1, entries: {}, pending: {} }
    }
  }

  /**
   * 写派生元数据。**按段合并**：`entries` 与 `pending` 各写各的，互不清空。
   *
   * 这条是真 bug 修出来的：`writeMemory` 与 `writePending` 各自只写自己那一段，
   * 直接覆盖整份文件会让另一段（以及 `reason` 这类字段）静默消失。
   *
   * @param {{ entries?: object, pending?: object }} patch
   * @returns {boolean}
   */
  function writeState(patch) {
    const current = readState()
    const next = {
      version: 1,
      entries: patch && 'entries' in patch ? patch.entries : current.entries,
      pending: patch && 'pending' in patch ? patch.pending : (current.pending ?? {}),
    }
    return writeRaw(STATE_FILE, `${JSON.stringify(next, null, 2)}\n`)
  }

  /**
   * 读正式记忆。
   *
   * @returns {{ entries: Array<object>, revision: string, ok: boolean }}
   *   `ok: false` 表示读盘失败（不是"空"）——注入层据此决定要不要沿用上一版。
   */
  function readMemory() {
    const raw = readRaw(MEMORY_FILE)
    if (raw === null) {
      if (memoryCache) return { entries: parseEntries(memoryCache.text), revision: memoryCache.revision, ok: false }
      return { entries: [], revision: '', ok: false }
    }
    const revision = hashEntry(raw)
    memoryCache = { text: raw, revision }
    const state = readState()
    const entries = parseEntries(raw).map((entry) => decorate(entry, state))
    return { entries, revision, ok: true }
  }

  /** 把派生元数据贴到条目上；没有元数据的条目拿默认值（使用者手写的行就是这样）。 */
  function decorate(entry, state) {
    const meta = state.entries?.[entry.id]
    return {
      id: entry.id,
      text: entry.text,
      weight: Number.isFinite(meta?.weight) ? meta.weight : WEIGHT_USER,
      createdAt: typeof meta?.createdAt === 'string' ? meta.createdAt : null,
      updatedAt: typeof meta?.updatedAt === 'string' ? meta.updatedAt : null,
      source: typeof meta?.source === 'string' ? meta.source : 'manual',
      hits: Number.isFinite(meta?.hits) ? meta.hits : 0,
    }
  }

  /**
   * 写正式记忆。`expectedRevision` 给了就必须与磁盘一致，否则拒绝（`CONFLICT`）。
   *
   * @param {Array<{ text: string, weight?: number, source?: string }>} entries
   * @param {{ expectedRevision?: string }} [options]
   * @returns {{ ok: boolean, code?: string, revision?: string, message?: string }}
   */
  function writeMemory(entries, { expectedRevision } = {}) {
    const current = readRaw(MEMORY_FILE)
    if (current === null) return { ok: false, code: 'READ_FAILED', message: `读不到 ${MEMORY_FILE}` }
    const currentRevision = hashEntry(current)
    if (typeof expectedRevision === 'string' && expectedRevision && expectedRevision !== currentRevision) {
      return {
        ok: false,
        code: 'CONFLICT',
        message: `${MEMORY_FILE} 在写入前被改过（磁盘 revision ${currentRevision}，调用方持有 ${expectedRevision}）；请重新读取后再写`,
      }
    }

    const now = new Date().toISOString()
    const state = readState()
    const nextState = { version: 1, entries: {} }
    const seen = new Set()
    const lines = []
    for (const entry of entries) {
      const text = normalizeEntry(entry?.text)
      if (!text) continue
      const id = hashEntry(text)
      if (seen.has(id)) continue
      seen.add(id)
      lines.push(text)
      const previous = state.entries?.[id]
      nextState.entries[id] = {
        weight: Number.isFinite(entry?.weight) ? entry.weight : (previous?.weight ?? WEIGHT_USER),
        createdAt: typeof previous?.createdAt === 'string' ? previous.createdAt : now,
        // 只有**新条目**才盖 now：每次写盘都刷新全部条目的 updatedAt，会让注入排序
        // （权重 → updatedAt 降序）退化成文件顺序，新加的记忆永远排在最后被预算裁掉。
        updatedAt: typeof previous?.updatedAt === 'string' ? previous.updatedAt : now,
        source: typeof entry?.source === 'string' ? entry.source : (previous?.source ?? 'manual'),
        hits: Number.isFinite(previous?.hits) ? previous.hits : 0,
      }
    }

    const text = renderEntries(lines, { title: MEMORY_TITLE, note: MEMORY_NOTE })
    if (!writeRaw(MEMORY_FILE, text)) return { ok: false, code: 'WRITE_FAILED', message: `写不进 ${MEMORY_FILE}` }
    writeState({ entries: nextState.entries })
    const revision = hashEntry(text)
    memoryCache = { text, revision }
    return { ok: true, revision }
  }

  /**
   * 读待确认队列。
   *
   * @returns {{ entries: Array<object>, revision: string, ok: boolean }}
   */
  function readPending() {
    const raw = readRaw(PENDING_FILE)
    if (raw === null) return { entries: [], revision: '', ok: false }
    const state = readState()
    const entries = parseEntries(raw).map((entry) => {
      const meta = state.pending?.[entry.id]
      return {
        id: entry.id,
        text: entry.text,
        origin: typeof meta?.origin === 'string' ? meta.origin : 'agent',
        proposedAt: typeof meta?.proposedAt === 'string' ? meta.proposedAt : null,
        reason: typeof meta?.reason === 'string' ? meta.reason : null,
      }
    })
    return { entries, revision: hashEntry(raw), ok: true }
  }

  /**
   * 写待确认队列。
   *
   * @param {Array<{ text: string, origin?: string, reason?: string }>} entries
   * @returns {{ ok: boolean, code?: string, message?: string }}
   */
  function writePending(entries) {
    const now = new Date().toISOString()
    const state = readState()
    const nextPending = {}
    const seen = new Set()
    const lines = []
    for (const entry of entries) {
      const text = normalizeEntry(entry?.text)
      if (!text) continue
      const id = hashEntry(text)
      if (seen.has(id)) continue
      seen.add(id)
      lines.push(text)
      const previous = state.pending?.[id]
      nextPending[id] = {
        origin: typeof entry?.origin === 'string' ? entry.origin : (previous?.origin ?? 'agent'),
        proposedAt: typeof previous?.proposedAt === 'string' ? previous.proposedAt : now,
        reason: typeof entry?.reason === 'string' ? entry.reason : (previous?.reason ?? null),
      }
    }
    const text = renderEntries(lines, { title: PENDING_TITLE, note: PENDING_NOTE })
    if (!writeRaw(PENDING_FILE, text)) return { ok: false, code: 'WRITE_FAILED', message: `写不进 ${PENDING_FILE}` }
    writeState({ pending: nextPending })
    return { ok: true }
  }

  /**
   * 追加到归档（只增不删）。
   *
   * @param {Array<string>} texts
   * @returns {boolean}
   */
  function appendArchive(texts) {
    const clean = texts.map(normalizeEntry).filter(Boolean)
    if (clean.length === 0) return true
    const raw = readRaw(ARCHIVE_FILE)
    const existing = raw === null ? '' : raw
    const body = existing.trim() ? `${existing.trimEnd()}\n` : renderEntries([], { title: ARCHIVE_TITLE, note: ARCHIVE_NOTE })
    const stamp = new Date().toISOString().slice(0, 10)
    const block = clean.map((text) => `- ${stamp} ${text}`).join('\n')
    return writeRaw(ARCHIVE_FILE, `${body}${block}\n`)
  }

  /** 记忆目录（供工具回报路径）。 */
  function location() {
    return {
      dir: root,
      memory: fileOf(MEMORY_FILE),
      pending: fileOf(PENDING_FILE),
      archive: fileOf(ARCHIVE_FILE),
      state: fileOf(STATE_FILE),
    }
  }

  return { readMemory, writeMemory, readPending, writePending, appendArchive, readState, writeState, location }
}
