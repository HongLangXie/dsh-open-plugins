/**
 * 判断"这个文件是不是某个包的客户端 bundle"。
 *
 * 判据与宿主一致（`@deepseek-ai/dsh-client-modules` 只认 `exports["./client"]`）：
 *   1. 从文件往上找**最近的** `package.json`；
 *   2. 它必须有 `dsh.client`；
 *   3. `exports["./client"]` 解析出来的路径必须**就是**这个文件。
 *
 * 为什么不能只看文件名：`plugins/youdao/src/client.js` 是**服务端**模块（ESM、import node:crypto），
 * 按名字判会把它当客户端半边，误拦正常写入。
 *
 * 为什么"最近的 package.json 没有 dsh.client 就停"：再往上就是仓库根/工作区根，
 * 那不是这个文件的归属包；继续往上找只会把无关的 package.json 当成它的。
 */
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'

/** package.json 解析缓存：`路径 → { mtimeMs, pkg }`。写盘频繁时省掉重复解析。 */
const packageCache = new Map()

/** 读一个 package.json（带 mtime 缓存）；读不到/不是 JSON 返回 null。 */
function readPackage(pkgPath) {
  let stat
  try {
    stat = statSync(pkgPath)
  } catch {
    return null
  }
  if (!stat.isFile()) return null
  const cached = packageCache.get(pkgPath)
  if (cached !== undefined && cached.mtimeMs === stat.mtimeMs) return cached.pkg
  let pkg = null
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch {
    pkg = null
  }
  packageCache.set(pkgPath, { mtimeMs: stat.mtimeMs, pkg })
  return pkg
}

/** 取 `exports["./client"]` 的字符串目标（支持 `"./x.js"` 与 `{ default: "./x.js" }` 两种写法）。 */
function clientExportTarget(pkg) {
  const exported = pkg?.exports?.['./client']
  const target = typeof exported === 'string' ? exported : exported?.default
  return typeof target === 'string' ? target : null
}

/**
 * @param {string} filePath 被写入的文件（绝对或相对路径）
 * @returns {{ file: string, name: string, dir: string } | null} 是客户端 bundle 就返回归属信息
 */
export function clientBundleOf(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return null
  const absolute = path.resolve(filePath)
  let dir = path.dirname(absolute)
  for (let depth = 0; depth < 16; depth += 1) {
    const pkgPath = path.join(dir, 'package.json')
    const pkg = readPackage(pkgPath)
    if (pkg !== null) {
      // 最近的 package.json 就是这个文件的归属包；它没有 dsh.client 就不是客户端 bundle。
      if (pkg?.dsh?.client === undefined) return null
      const target = clientExportTarget(pkg)
      if (target === null) return null
      const resolved = path.resolve(dir, target)
      if (resolved.toLowerCase() !== absolute.toLowerCase()) return null
      return { file: resolved, name: typeof pkg.name === 'string' ? pkg.name : '', dir }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/** 测试用：清掉 package.json 缓存。 */
export function clearPackageCache() {
  packageCache.clear()
}
