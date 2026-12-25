/**
 * 插件清单与来源推导。
 *
 * "这个插件是从哪来的"不用额外记账：profile 的 `package.json` 写出了**声明**（谁、什么范围），
 * `pnpm-lock.yaml` 写出了**结果**（最终装的哪个版本、哪个 commit）。两份一合就是完整来源。
 *
 * 为什么不用 YAML 解析库：插件规范要求零依赖，而这里只需要 lockfile 里**很小的一段**
 * （`importers` → 根包 → dependencies）。所以用一个带缩进跟踪的行解析器，解析不了就**优雅降级**
 * （返回空表、标注"版本未解析"），绝不假装成功。
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'

/** git 简写到主机的映射（与 pnpm 的简写表一致）。 */
const GIT_SHORTHAND = {
  github: 'github.com',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
  gist: 'gist.github.com',
}

/** 连字符包名（可能带 scope 引号）。 */
function cleanName(raw) {
  return String(raw).trim().replace(/^['"]|['"]$/g, '')
}

/**
 * 解析 pnpm-lock.yaml 的根 importer 依赖表。
 *
 * 只认这个形状（pnpm v9）：
 * ```yaml
 * importers:
 *   .:
 *     dependencies:
 *       some-pkg:
 *         specifier: ^1.0.0
 *         version: 1.0.0
 * ```
 * 结构对不上就返回空表——调用方据此降级，而不是拿一个猜出来的结果当真相。
 *
 * @param {string} text lockfile 全文
 * @returns {Map<string, { specifier?: string, version?: string }>}
 */
export function parseLockfileImporters(text) {
  const result = new Map()
  const lines = String(text ?? '').split(/\r?\n/)
  let inImporters = false
  let inRootImporter = false
  let inGroup = false
  let current = ''

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    const body = line.trim()

    if (indent === 0) {
      inImporters = body === 'importers:'
      inRootImporter = false
      inGroup = false
      current = ''
      continue
    }
    if (!inImporters) continue

    if (indent === 2) {
      // 根 importer 的键就是 `.`
      inRootImporter = body === '.:' || body === '.'
      inGroup = false
      current = ''
      continue
    }
    if (!inRootImporter) continue

    if (indent === 4) {
      inGroup = /^(dependencies|devDependencies|optionalDependencies|peerDependencies):$/.test(body)
      current = ''
      continue
    }
    if (!inGroup) continue

    if (indent === 6 && body.endsWith(':')) {
      current = cleanName(body.slice(0, -1))
      if (!result.has(current)) result.set(current, {})
      continue
    }
    if (indent === 8 && current) {
      const entry = result.get(current)
      const specifier = /^specifier:\s*(.*)$/.exec(body)
      if (specifier) {
        entry.specifier = cleanName(specifier[1]) || undefined
        continue
      }
      const version = /^version:\s*(.*)$/.exec(body)
      if (version) entry.version = cleanName(version[1]) || undefined
    }
  }

  return result
}

/** 从解析结果里挖出 commit SHA（codeload 直链或 `git+...#sha` 都认）。 */
export function commitOf(resolved) {
  if (typeof resolved !== 'string') return undefined
  const hash = resolved.match(/([0-9a-f]{7,40})/i)
  return hash ? hash[1] : undefined
}

/**
 * 推导一个依赖的来源。
 *
 * @param {string} spec package.json 里写的声明（如 `^1.2.3`、`github:owner/repo`、`file:../x`）
 * @param {{ specifier?: string, version?: string }} [lockEntry] lockfile 里的解析结果
 * @param {string} [name] 包名（拼 registry 链接用）
 * @returns {{ kind: 'registry'|'git'|'file'|'link'|'url', url?: string, version?: string, commit?: string, note?: string }}
 */
export function describePluginSource(spec, lockEntry, name = '') {
  const text = String(spec ?? '').trim()
  const resolved = lockEntry?.version

  // ① 本机路径：换台机器必然失效，必须显式标出来
  if (/^(file|link):/i.test(text) || path.isAbsolute(text) || /^\.{1,2}[\\/]/.test(text)) {
    const kind = /^link:/i.test(text) ? 'link' : 'file'
    return {
      kind,
      url: text.replace(/^(file|link):/i, ''),
      version: resolved,
      note: '本机路径来源：换到别的电脑必然失效，需要在那边重新指定路径，或改用 registry / git 来源',
    }
  }

  // ② git 简写
  const shorthand = /^(github|gitlab|bitbucket|gist):(.+)$/i.exec(text)
  if (shorthand) {
    const host = GIT_SHORTHAND[shorthand[1].toLowerCase()]
    const repo = shorthand[2].replace(/#.*$/, '')
    return {
      kind: 'git',
      url: `https://${host}/${repo}.git`,
      version: resolved,
      commit: commitOf(resolved),
      note: '从 git 仓库安装',
    }
  }

  // ③ 完整 git 地址
  if (/^git\+|^git@|^ssh:\/\//i.test(text) || /\.git(#|$)/i.test(text)) {
    return {
      kind: 'git',
      url: text.replace(/^git\+/, '').replace(/#.*$/, ''),
      version: resolved,
      commit: commitOf(resolved),
      note: '从 git 仓库安装',
    }
  }

  // ④ 其它 http(s)：可能是 tarball 直链
  if (/^https?:\/\//i.test(text)) {
    return { kind: 'url', url: text, version: resolved, note: '从 URL 安装（可能是 tarball 直链）' }
  }

  // ⑤ 剩下就是 npm registry
  return {
    kind: 'registry',
    url: name ? `https://www.npmjs.com/package/${name}` : undefined,
    version: resolved,
    note: resolved ? undefined : '版本未解析（lockfile 里查不到，可能是新装还没写锁文件）',
  }
}

/**
 * 组装一个 profile 的插件清单。
 *
 * @param {string} dshHome
 * @param {string} profileName
 * @returns {Promise<{ profile: string, bundles: string[], plugins: Array<object>, problems: string[] }>}
 */
export async function buildInventory(dshHome, profileName) {
  const dir = path.join(dshHome, 'profiles', profileName)
  const problems = []

  let pkg
  try {
    pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  } catch (error) {
    return { profile: profileName, bundles: [], plugins: [], problems: [`读不到 profile 的 package.json：${error.message}`] }
  }

  let lock = new Map()
  try {
    lock = parseLockfileImporters(await readFile(path.join(dir, 'pnpm-lock.yaml'), 'utf8'))
    if (!lock.size) problems.push('pnpm-lock.yaml 解析不出根依赖表（结构变了？），版本会显示"未解析"')
  } catch (error) {
    if (error?.code !== 'ENOENT') problems.push(`读 pnpm-lock.yaml 失败：${error.message}`)
    else problems.push('没有 pnpm-lock.yaml，插件版本只能看到声明、看不到实际装的版本')
  }

  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? [...pkg.dsh.profile.bundles] : []
  const bundleSet = new Set(bundles)
  // bundles 里可能出现没有对应 dependencies 条目的名字（例如官方内置包）；那些也要记一笔
  const names = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {}), ...bundles])

  const plugins = []
  for (const name of [...names].sort()) {
    const isDependency = Object.hasOwn(pkg.dependencies ?? {}, name) || Object.hasOwn(pkg.devDependencies ?? {}, name)
    const spec = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name] ?? ''
    const source = isDependency
      ? describePluginSource(spec, lock.get(name), name)
      : { kind: 'builtin', note: '在图层列表里但没有依赖声明（官方内置或由别的方式提供）' }
    plugins.push({
      name,
      spec,
      resolvedVersion: lock.get(name)?.version,
      enabled: bundleSet.has(name),
      source,
    })
  }

  return { profile: profileName, bundles, plugins, problems }
}

/** 列出 DSH_HOME 下所有有 package.json 的 profile 名。 */
export async function listProfiles(dshHome) {
  const { safeReadDir } = await import('./paths.js')
  const dir = path.join(dshHome, 'profiles')
  const names = []
  for (const entry of await safeReadDir(dir)) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue
    try {
      await readFile(path.join(dir, entry.name, 'package.json'), 'utf8')
      names.push(entry.name)
    } catch {
      // 没有 package.json 就不算一个 profile
    }
  }
  return names.sort()
}
