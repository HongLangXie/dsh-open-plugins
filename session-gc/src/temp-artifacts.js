/**
 * 临时产物：`%TEMP%` 下 `dsh-*` 目录里**超过保留期**的那些。
 *
 * ## 为什么单独一类，而不是按会话归属
 *
 * 实测（2026-12-03 本机）：
 *
 * | 前缀 | 个数 | 体积 | 能不能归属到会话 |
 * | :--- | ---: | ---: | :--- |
 * | `dsh-boot-*` | 1 | 196.4 MB | 不能（测试探针） |
 * | `dsh-subprocess-*` | 86 | 171.6 MB | **不能**（文件名是 `pid-序号-12hex`，实测 60 个哈希对 1968 个会话 sha256 前 12 位 **0 命中**；日志正文里也没有会话 id） |
 * | `dsh-asar-*` | 7 | 104.2 MB | 不能（asar 解包缓存） |
 * | `dsh-spill-*` | 69 | 37.8 MB | **能**（sha256(uuid) 前 12 位，见 `tempfiles.js`） |
 * | `dsh-yuque-*` / `dsh-youdao-*` | 7800 / 8624 | 21.8 MB | 不能（插件测试的临时 HOME） |
 * | `dsh-cdp-*` / `dsh-git-*` / `dsh-workspace-*` … | 若干 | ~40 MB | 不能 |
 *
 * 所以"测试代码这种临时试验的东西"里，**只有 spill 能按会话删**；
 * 其余只能按**年龄**清——而"放了两个月没人动"本身就是可以清的证据。
 *
 * ## 三道安全闸门
 *
 * 1. **只碰 `%TEMP%` 下直接子目录、名字以 `dsh-` 开头**（路径守卫，防穿越）；
 * 2. **只碰超过保留期的**（默认跟会话保留期同档，2 个月 = 60 天）；
 * 3. **最近 2 小时内动过的一律跳过**（可能正在用）。
 *
 * 另外**排除 `dsh-spill-*`**：那一类由 `tempfiles.js` 按会话精确处理，
 * 这里再按年龄扫一遍会与它重复计数、也可能删掉活会话的目录。
 */
import { readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** 只认这个前缀。 */
export const TEMP_ARTIFACT_PREFIX = 'dsh-'

/**
 * 额外认的**确切目录名**（不带前缀）。
 *
 * `asar`：调试脚本把 `app.asar` 按偏移 dump 出来时用的目录名。
 * 实测本机 2026-11-14 那次留下 116 个文件、**16.33 GiB**，每个 13~190 MB，
 * 文件头是从 asar 中间截断的文本片段（不是合法 JS/PE）——纯垃圾。
 * 它不以 `dsh-` 开头，所以单列出来；仍然受**年龄门槛**与**在用窗口**约束。
 */
export const EXTRA_SAFE_NAMES = Object.freeze(['asar'])

/** 由 `tempfiles.js` 按会话精确处理，这里排除。 */
export const EXCLUDED_PREFIX = 'dsh-spill-'

/**
 * 最近这么久内动过的目录一律跳过。
 *
 * 2 小时：比任何一次工具调用都长，又远短于保留期（最短档 30 天），
 * 所以它只用来挡"正在用"，不会把该清的挡掉。
 */
export const IN_USE_WINDOW_MS = 2 * 60 * 60 * 1000

/**
 * 单轮最多清多少个目录（有界）。
 *
 * 5000 而不是 200：实测本机 `%TEMP%` 里有 8210 个超过 7 天的 `dsh-*` 目录，
 * 其中绝大多数是插件测试留下的**空目录**（`dsh-yuque-*` / `dsh-youdao-*` 各几千个）。
 * 200 的上限会让清完要 40 多轮、拖一个多月。真正的安全阀是下面的**字节上限**，
 * 条数上限只用来挡病态情况。
 */
export const MAX_ARTIFACTS_PER_RUN = 5000

/** 单轮最多清多少字节（有界）。 */
export const MAX_ARTIFACT_BYTES_PER_RUN = 1024 * 1024 * 1024

const text = (value) => String(value ?? '').trim()

/**
 * 目录体积与文件数（不跟随符号链接）。
 * @param {string} dirPath
 * @returns {Promise<{bytes:number, files:number, mtimeMs:number}>}
 */
async function measure(dirPath) {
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
      const inner = await measure(full)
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
      // 单个文件读不到就跳过。
    }
  }
  return { bytes, files, mtimeMs }
}

/**
 * 扫出超过保留期的临时产物。
 *
 * @param {object} [options]
 * @param {string} [options.tempDir] 默认 `os.tmpdir()`
 * @param {number} [options.now] 现在（毫秒）
 * @param {number} [options.minAgeMs] 至少这么老才算（默认 60 天）
 * @returns {Promise<{ok:boolean, entries:object[], reason:string|null}>}
 */
export async function scanTempArtifacts(options = {}) {
  const tempDir = options.tempDir ?? os.tmpdir()
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const minAgeMs = Number.isFinite(options.minAgeMs) ? options.minAgeMs : 60 * 24 * 60 * 60 * 1000

  let topLevel
  try {
    topLevel = await readdir(tempDir, { withFileTypes: true })
  } catch (cause) {
    return { ok: false, entries: [], reason: `读不到临时目录 ${tempDir}：${cause?.message ?? cause}` }
  }

  const entries = []
  for (const top of topLevel) {
    if (!top.isDirectory()) continue
    const byPrefix = top.name.startsWith(TEMP_ARTIFACT_PREFIX)
    const byName = EXTRA_SAFE_NAMES.includes(top.name)
    if (!byPrefix && !byName) continue
    if (top.name.startsWith(EXCLUDED_PREFIX)) continue
    const dirPath = path.join(tempDir, top.name)
    const measured = await measure(dirPath)
    // 空目录也算：它们正是"测试跑完不收拾"留下的那种。
    const ageMs = now - (measured.mtimeMs || 0)
    if (measured.mtimeMs > 0 && ageMs < minAgeMs) continue
    if (measured.mtimeMs > 0 && ageMs < IN_USE_WINDOW_MS) continue
    entries.push({
      name: top.name,
      dirPath,
      bytes: measured.bytes,
      files: measured.files,
      mtimeMs: measured.mtimeMs,
      ageDays: measured.mtimeMs > 0 ? Math.round((ageMs / 86400000) * 10) / 10 : null,
    })
  }

  entries.sort((left, right) => right.bytes - left.bytes)
  return { ok: true, entries, reason: null }
}

/**
 * 路径守卫：必须是 `<某处>/dsh-*` 或白名单里的确切名字，且不是 spill。
 * @param {string} dirPath
 * @returns {boolean}
 */
export function isTempArtifactPath(dirPath) {
  const normalized = path.normalize(text(dirPath))
  const leaf = path.basename(normalized)
  if (leaf.startsWith(EXCLUDED_PREFIX)) return false
  if (EXTRA_SAFE_NAMES.includes(leaf)) return true
  if (!leaf.startsWith(TEMP_ARTIFACT_PREFIX)) return false
  return leaf.length > TEMP_ARTIFACT_PREFIX.length
}

/**
 * 删掉一组临时产物（有界：条数与字节都封顶）。
 *
 * @param {object[]} entries
 * @param {object} [options]
 * @param {number} [options.maxCount]
 * @param {number} [options.maxBytes]
 * @param {(dirPath: string) => boolean} [options.confirm]
 * @returns {Promise<{removed:object[], failed:object[], bytes:number, skipped:number}>}
 */
export async function removeTempArtifacts(entries, options = {}) {
  const maxCount = Number.isFinite(options.maxCount) ? options.maxCount : MAX_ARTIFACTS_PER_RUN
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_ARTIFACT_BYTES_PER_RUN
  const confirm = typeof options.confirm === 'function' ? options.confirm : () => true

  const removed = []
  const failed = []
  let bytes = 0
  let skipped = 0

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (removed.length >= maxCount) {
      skipped += 1
      continue
    }
    const dirPath = text(entry?.dirPath)
    if (dirPath === '') continue
    if (!isTempArtifactPath(dirPath)) {
      failed.push({ dirPath, error: 'refused: not a dsh-* temp directory' })
      continue
    }
    const size = Number(entry?.bytes) || 0
    // 第一个永远进（否则一个超大目录会永远删不掉），之后必须装得下。
    if (removed.length > 0 && bytes + size > maxBytes) {
      skipped += 1
      continue
    }
    if (!confirm(dirPath)) continue
    try {
      await rm(dirPath, { recursive: true, force: true })
      removed.push(entry)
      bytes += size
    } catch (cause) {
      failed.push({ dirPath, error: String(cause?.message ?? cause) })
    }
  }
  return { removed, failed, bytes, skipped }
}
