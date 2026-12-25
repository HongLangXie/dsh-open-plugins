/**
 * 规模探针：这个工作区**到底有多大**。
 *
 * 为什么要它：模型不会主动判"这活有多大"——那正是它被骂"傻"的地方。
 * 所以由插件用机械信号判：数文件。数出来的数还要能**说给模型听**（"1842 个文件"），
 * 因为具体数字比"这是个工程"有说服力。
 *
 * 有界（原则 7）：最多走 `maxEntries` 个目录项、跳过依赖与产物目录、按 cwd 缓存 `ttlMs`。
 * 绝不因为探测而拖慢请求：缓存命中时零 IO。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 这些目录不算"工程内容"：依赖、构建产物、缓存、版本库内部。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target',
  '__pycache__', '.venv', 'venv', '.next', '.nuxt', '.cache', '.tmp', 'coverage',
])

/**
 * @param {object} [options]
 * @param {number} [options.maxEntries] 最多遍历多少个目录项（默认 20000）
 * @param {number} [options.ttlMs] 同一 cwd 的缓存时长（默认 60000）
 * @param {object} [options.io] `{ readdirSync, statSync }`，测试注入
 * @param {() => number} [options.now] 时钟，测试注入
 * @returns {(cwd: string | undefined) => { files: number, truncated: boolean, known: boolean }}
 */
export function createScaleProbe(options = {}) {
  const maxEntries = Number.isFinite(options.maxEntries) && options.maxEntries > 0 ? Math.floor(options.maxEntries) : 20000
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : 60000
  const io = options.io ?? fs
  const now = options.now ?? Date.now
  /** @type {Map<string, { at: number, value: { files: number, truncated: boolean, known: boolean } }>} */
  const cache = new Map()

  return function probe(cwd) {
    if (typeof cwd !== 'string' || !cwd.trim()) return { files: 0, truncated: false, known: false }
    const root = path.resolve(cwd)
    const hit = cache.get(root)
    const at = now()
    if (hit && at - hit.at < ttlMs) return hit.value

    let files = 0
    let visited = 0
    let truncated = false
    const stack = [root]
    while (stack.length > 0) {
      const dir = stack.pop()
      let entries
      try {
        entries = io.readdirSync(dir, { withFileTypes: true })
      } catch {
        continue // 读不动的目录直接跳过：探测不许让请求失败
      }
      for (const entry of entries) {
        visited += 1
        if (visited > maxEntries) {
          truncated = true
          break
        }
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue
          stack.push(path.join(dir, entry.name))
        } else if (entry.isFile()) {
          files += 1
        }
      }
      if (truncated) break
    }

    const value = { files, truncated, known: true }
    cache.set(root, { at, value })
    return value
  }
}

/** 测试用：清空缓存（生产代码不调用）。 */
export function clearProbeCache() {
  // 缓存是每次 createScaleProbe 的闭包私有的，这里只提供语义入口。
}
