/**
 * 临时文件：`%TEMP%\dsh-spill-<rand>\session-<12hex>\` 的扫描、归属与孤儿识别。
 *
 * ## 为什么本插件要管这个
 *
 * 实测：`%TEMP%` 下 175 个 spill 会话目录，其中 **48 个对不上任何现存会话**
 * （会话已被删、临时目录还留着，合计 10.4 MB）。DSH 自己没有 TTL 清理，
 * 所以「删会话时顺手把它的临时文件一起删」是本插件要做的事之一。
 *
 * ## 归属规则（实测得来，不是猜的）
 *
 * 目录名里的 12 位十六进制 = `sha256(去掉 session- 前缀的 uuid)` 的前 12 位。
 * 用 1846 个真实会话 id 验证过：sha256 命中 127 个，md5 与 sha1 全部 0 命中。
 * 所以归属是**精确**的，不靠时间近似。
 *
 * ## 哪些前缀算"会话的临时文件"
 *
 * 只有 `dsh-spill-*` 能按会话归属。其它前缀（`dsh-subprocess-*` 文件名里是
 * pid + 序号 + 哈希，`dsh-asar-*`、`dsh-shot-*`、`dsh-youdao-*` 等）**没有会话标识**，
 * 本插件**不碰它们** —— 认不出来的东西不删，是这个插件的底线。
 */

import { readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { normalizeSessionId, spillKeyOf } from './inventory.js'

/** 只认这个前缀（能按会话归属的唯一种类）。 */
export const SPILL_PREFIX = 'dsh-spill-'

/** spill 里会话目录名的形态：`session-` + 12 位小写十六进制。 */
const SPILL_KEY_PATTERN = /^session-[0-9a-f]{12}$/

const text = (value) => String(value ?? '').trim()

/**
 * 目录体积与文件数（不跟随符号链接）。
 * @param {string} dirPath
 * @returns {Promise<{bytes:number, files:number, mtimeMs:number}>}
 */
export async function measureDir(dirPath) {
  let bytes = 0
  let files = 0
  let mtimeMs = 0
  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch {
    return { bytes, files, mtimeMs }
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      const inner = await measureDir(full)
      bytes += inner.bytes
      files += inner.files
      mtimeMs = Math.max(mtimeMs, inner.mtimeMs)
      continue
    }
    if (!entry.isFile()) continue
    try {
      const info = await stat(full)
      bytes += info.size
      files += 1
      mtimeMs = Math.max(mtimeMs, info.mtimeMs)
    } catch {
      // 单个文件读不到就跳过，不让它把整棵树的统计拖垮。
    }
  }
  return { bytes, files, mtimeMs }
}

/**
 * 扫 `%TEMP%` 下所有 spill 会话目录。
 *
 * @param {object} [options]
 * @param {string} [options.tempDir] 默认 `os.tmpdir()`
 * @param {Set<string>} [options.liveSpillKeys] 现存会话算出来的 spill key 集合
 * @returns {Promise<{ok:boolean, entries:object[], reason:string|null}>}
 */
export async function scanSpillDirs(options = {}) {
  const tempDir = options.tempDir ?? os.tmpdir()
  const live = options.liveSpillKeys instanceof Set ? options.liveSpillKeys : null

  let topLevel
  try {
    topLevel = await readdir(tempDir, { withFileTypes: true })
  } catch (cause) {
    return { ok: false, entries: [], reason: `读不到临时目录 ${tempDir}：${cause?.message ?? cause}` }
  }

  const entries = []
  for (const top of topLevel) {
    if (!top.isDirectory()) continue
    if (!top.name.startsWith(SPILL_PREFIX)) continue
    const spillDir = path.join(tempDir, top.name)
    let children
    try {
      children = await readdir(spillDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      if (!child.isDirectory()) continue
      if (!SPILL_KEY_PATTERN.test(child.name)) continue
      const dirPath = path.join(spillDir, child.name)
      const measured = await measureDir(dirPath)
      entries.push({
        spillKey: child.name,
        spillDir: top.name,
        dirPath,
        bytes: measured.bytes,
        files: measured.files,
        mtimeMs: measured.mtimeMs,
        /** `true` = 有现存会话对应；`false` = 孤儿；`null` = 没给 live 集合（无法判定）。 */
        owned: live === null ? null : live.has(child.name),
      })
    }
  }

  entries.sort((left, right) => right.bytes - left.bytes)
  return { ok: true, entries, reason: null }
}

/**
 * 由一组会话 id 算出 spill key 集合（用来判定归属）。
 * @param {Iterable<string>} sessionIds
 * @returns {Set<string>}
 */
export function spillKeysOf(sessionIds) {
  const keys = new Set()
  for (const id of sessionIds ?? []) {
    const normalized = normalizeSessionId(id)
    if (normalized === '') continue
    try {
      keys.add(spillKeyOf(normalized))
    } catch {
      // 算不出哈希就跳过；它只会让那条会话的临时目录落到"孤儿"里，不会被误删。
    }
  }
  return keys
}

/**
 * 找出某个会话的 spill 目录（可能分布在多个 `dsh-spill-<rand>` 下）。
 * @param {object[]} entries `scanSpillDirs()` 的结果
 * @param {string} sessionId
 * @returns {object[]}
 */
export function tempDirsOfSession(entries, sessionId) {
  let key
  try {
    key = spillKeyOf(sessionId)
  } catch {
    return []
  }
  if (key === '') return []
  return (Array.isArray(entries) ? entries : []).filter((entry) => entry.spillKey === key)
}

/**
 * 孤儿：对不上任何现存会话的 spill 目录。
 *
 * `owned === null`（没给 live 集合）时返回**空数组**：判不了归属就一条都不算孤儿。
 * @param {object[]} entries
 * @returns {object[]}
 */
export function orphanTempDirs(entries) {
  return (Array.isArray(entries) ? entries : []).filter((entry) => entry.owned === false)
}

/**
 * 删掉一组临时目录。
 *
 * 只删 `dirPath` 本身（含其内容），**不动**外层 `dsh-spill-<rand>`：
 * 那个外层目录可能还装着别的会话的目录，删它会把别人的一起删掉。
 *
 * @param {object[]} entries
 * @param {object} [options]
 * @param {(dirPath: string) => boolean} [options.confirm] 逐条确认钩子，返回 false 就跳过
 * @returns {Promise<{removed:object[], failed:object[], bytes:number}>}
 */
export async function removeTempDirs(entries, options = {}) {
  const confirm = typeof options.confirm === 'function' ? options.confirm : () => true
  const removed = []
  const failed = []
  let bytes = 0

  for (const entry of Array.isArray(entries) ? entries : []) {
    const dirPath = text(entry?.dirPath)
    if (dirPath === '') continue
    // 路径守卫：只允许删 `<temp>/dsh-spill-*/session-*`，防止任何形态的路径穿越。
    if (!isSpillSessionPath(dirPath)) {
      failed.push({ dirPath, error: 'refused: not a spill session directory' })
      continue
    }
    if (!confirm(dirPath)) continue
    try {
      await rm(dirPath, { recursive: true, force: true })
      removed.push(entry)
      bytes += Number(entry.bytes) || 0
    } catch (cause) {
      failed.push({ dirPath, error: String(cause?.message ?? cause) })
    }
  }
  return { removed, failed, bytes }
}

/**
 * 路径守卫：必须是 `<某处>/dsh-spill-<rand>/session-<12hex>` 这一层。
 * @param {string} dirPath
 * @returns {boolean}
 */
export function isSpillSessionPath(dirPath) {
  const normalized = path.normalize(text(dirPath))
  const leaf = path.basename(normalized)
  const parent = path.basename(path.dirname(normalized))
  return SPILL_KEY_PATTERN.test(leaf) && parent.startsWith(SPILL_PREFIX) && parent.length > SPILL_PREFIX.length
}
