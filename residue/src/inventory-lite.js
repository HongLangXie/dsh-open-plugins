/**
 * 本插件自己的一份「已装插件清单」。
 *
 * 为什么自己实现而不 import `git-backup` 的：**插件之间不许互相依赖**
 * （`README.md` 1.3 第 2 条——那会让"装一个插件"变成"装一串插件"）。
 * 而且这里需要的东西比那份少得多：只要回答"这个名字还有主吗"，不需要来源推导。
 *
 * 这份清单是**判断残留的唯一依据**（设计文档第二节）：同一个 `~/.dsh/xxx/` 目录，
 * 在装了对应插件时是工作数据，卸载之后才是残留。
 */
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'

/**
 * DSH 自己的顶层目录：**永远不动**（它们不是任何插件的）。
 * 依据是实测本机 `$DSH_HOME` 的构成：profiles / sessions / storages / dsh-runtimes 是骨架，
 * cache / skills / logs / tmp / data 是运行期产物。
 *
 * 2026-11-11 补三个：名字看起来"没人认领"，但删了会真的丢东西 ——
 *   - `attachments`：DSH 自己的附件存储（本机 181 个文件），不是插件的；
 *   - `plugins`：profile 的 `package.json` 用 `file:` 引用它里面的 tgz（例如 dsh-reclaim），
 *     删了插件就失去安装源；
 *   - `remote-workspaces`：remote-ssh 的本地镜像根，里面是远端项目的副本，
 *     清掉等于把工作区内容一起清掉。
 * 判据只看"目录名像不像插件"是不够的 —— 那是启发式，这三个必须硬编码在核心名单里。
 */
export const CORE_DIR_NAMES = new Set([
  'profiles', 'sessions', 'storages', 'dsh-runtimes',
  'cache', 'skills', 'logs', 'tmp', 'data', 'crash',
  'attachments', 'plugins', 'remote-workspaces',
])

/** 包名去掉 scope 与前缀后的"短名"，用来和目录名比。 */
export function shortNamesOf(packageName) {
  const name = String(packageName ?? '')
  const withoutScope = name.replace(/^@[^/]+\//, '')
  const names = new Set([name, withoutScope])
  // 只剥**一层**前缀：`dsh-plugin-x` → `x`，`dsh-x` → `x`。
  // 不要两套前缀都试（那会额外产出 `plugin-x` 这种不可能存在的目录名，属于无意义的多余匹配）。
  if (withoutScope.startsWith('dsh-plugin-')) names.add(withoutScope.slice('dsh-plugin-'.length))
  else if (withoutScope.startsWith('dsh-')) names.add(withoutScope.slice('dsh-'.length))
  return [...names]
}

/** 列出有哪些 profile（只认有 `package.json` 的目录）。 */
export async function listProfiles(dshHome) {
  const root = path.join(dshHome, 'profiles')
  const names = []
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return names
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    try {
      await readFile(path.join(root, entry.name, 'package.json'), 'utf8')
      names.push(entry.name)
    } catch {
      // 没有 package.json 就不算一个 profile
    }
  }
  return names.sort()
}

/** 读一个 profile 的 `package.json`；读不到就返回空壳。 */
async function readProfileManifest(dshHome, profile) {
  try {
    const text = await readFile(path.join(dshHome, 'profiles', profile, 'package.json'), 'utf8')
    const parsed = JSON.parse(text)
    return {
      dependencies: Object.keys(parsed?.dependencies ?? {}),
      devDependencies: Object.keys(parsed?.devDependencies ?? {}),
      bundles: Array.isArray(parsed?.dsh?.profile?.bundles) ? parsed.dsh.profile.bundles : [],
    }
  } catch {
    return { dependencies: [], devDependencies: [], bundles: [] }
  }
}

/**
 * 已装清单。
 * @param {string} dshHome
 * @returns {Promise<{ profiles: string[], perProfile: Record<string, {dependencies: string[], devDependencies: string[], bundles: string[]}>, packages: Set<string>, shortNames: Set<string> }>}
 */
export async function inventory(dshHome) {
  const profiles = await listProfiles(dshHome)
  const perProfile = {}
  const packages = new Set()
  for (const profile of profiles) {
    const manifest = await readProfileManifest(dshHome, profile)
    perProfile[profile] = manifest
    for (const name of [...manifest.dependencies, ...manifest.devDependencies]) packages.add(name)
    // bundles 里也可能有官方内置包（没有依赖声明），一起算进"装着的东西"
    for (const name of manifest.bundles) packages.add(name)
  }
  const shortNames = new Set()
  for (const name of packages) for (const short of shortNamesOf(name)) shortNames.add(short.toLowerCase())
  return { profiles, perProfile, packages, shortNames }
}

/**
 * 一个顶层目录名是否"有主"（属于已装插件或 DSH 核心）。
 * @param {string} dirName
 * @param {{ shortNames: Set<string> }} inv
 * @returns {'core'|'installed'|undefined}
 */
export function ownershipOf(dirName, inv) {
  if (dirName.startsWith('.')) return 'core'
  if (CORE_DIR_NAMES.has(dirName)) return 'core'
  if (inv?.shortNames?.has(String(dirName).toLowerCase())) return 'installed'
  return undefined
}
