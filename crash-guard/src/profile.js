/**
 * profile 的读写（**只读优先，写必须有备份**）。
 *
 * 三条纪律，来自三次真机崩溃的教训：
 *
 * 1. **绝不覆盖没有备份的东西**：`cordis.patch.yml` 先写 `.bak-heal-<时间戳>` 再动。
 * 2. **不删任何备份**：崩溃保护自己留的 `.bak-<时间戳>` 原样留着，自愈只**新增**不清理。
 * 3. **写失败不抛**：插件把宿主搞挂是最糟的结局，所有 IO 错误都变成返回值里的 `error`。
 */

import { copyFile, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { countEntries } from './snapshot.js'
import { isValidPatchList } from './yaml.js'

/** 读 `<DSH_HOME>`：与验收脚本、其它自研插件保持同一优先级。 */
export function resolveDshHome(env = process.env) {
  return env.DSH_HOME || path.join(env.USERPROFILE || env.HOME || '.', '.dsh')
}

/**
 * 读 profile 名（宿主不注入 DSH_PROFILE，所以给默认值）。
 *
 * 优先级：`config.profileName` > `DSH_PROFILE` > `DSH_PROFILE_DIR` 的 basename > `'desktop'`。
 *
 * 为什么还要看 `DSH_PROFILE_DIR`：宿主有时只给目录（`<DSH_HOME>/profiles/<名>`），
 * 不给名字。这时从 basename 反推，比一律落到 `desktop` 更接近真相
 * （落到 desktop 会去读写**另一个** profile，比读不到更糟）。
 */
export function resolveProfileName(env = process.env, config = {}) {
  const configured = config && typeof config.profileName === 'string' ? config.profileName : ''
  if (configured) return configured
  if (env.DSH_PROFILE) return env.DSH_PROFILE
  if (env.DSH_PROFILE_DIR) {
    // 去掉结尾的分隔符，否则 basename 会是空串
    const base = path.basename(String(env.DSH_PROFILE_DIR).replace(/[\\/]+$/, ''))
    if (base) return base
  }
  return 'desktop'
}

/** 一次读全：profile 的 package.json、patch 大小、可用备份。读不到就返回对应字段的 null。 */
export async function readProfileState({ home, profile }) {
  const dir = path.join(home, 'profiles', profile)
  const pkgPath = path.join(dir, 'package.json')
  const patchPath = path.join(dir, 'cordis.patch.yml')

  let pkg = null
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  } catch {
    pkg = null
  }

  let patch = null
  try {
    const info = await stat(patchPath)
    // 顺手数一下条目：2026-11-26 起"patch 被宿主重写回完整大小、但条目少了一半"
    // 也是崩溃现场（见 heal.js 文件头）。只读一次文件，30 KB 量级，启动时无所谓。
    let entries = 0
    try {
      entries = countEntries(await readFile(patchPath, 'utf8'))
    } catch {
      entries = 0
    }
    patch = { size: info.size, mtimeMs: info.mtimeMs, entries }
  } catch {
    patch = null
  }

  return {
    dir,
    pkgPath,
    patchPath,
    pkg,
    patch,
    bundles: Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [],
    deps: Object.keys(pkg?.dependencies ?? {}),
    // `installed` = node_modules 里**真的装得出来**的包名（见 listInstalledPackages）。
    // 它和 `deps` 不是一回事：`deps` 是"声明要装"，`installed` 是"实际装成了"。
    // 自愈只该把后者写回 bundles —— 把装不出来的包写进去，下一次启动就会再崩一次。
    installed: await listInstalledPackages(path.join(dir, 'node_modules')),
    backups: await listPatchBackups(dir),
    packageBackups: await listPackageBackups(dir),
  }
}

/**
 * 列出 `node_modules` 里**真的装得出来**的包名（支持 scoped 包）。
 *
 * ## 为什么只认"能读到合法 package.json"的目录
 *
 * `node_modules` 里出现一个目录，**不等于**这个包能用：
 *   - 装到一半被打断 → 目录在、`package.json` 没写完（JSON 坏）；
 *   - pnpm 的软链指向已被清掉的 store → 目录在、读进去 ENOENT；
 *   - 手工 `mkdir` 出来的空壳 → 目录在、里面什么都没有。
 *
 * 自愈的用途是"把该装的包写回 `dsh.profile.bundles`"。写进去一个装不出来的包，
 * 宿主启动时解析失败 → **制造下一次崩溃**，比不写更糟。所以判据不是"目录存在"，
 * 而是"这个目录里能读到一份合法 `package.json`"——那才是"装得出来"的最小证据。
 *
 * ## 永不抛
 *
 * 任何 IO 错误（读不到 node_modules、某个包读不了、JSON 坏）都只让**那一个包**不计入；
 * 整个函数永远返回数组。插件把宿主搞挂是最糟的结局，这里同理。
 *
 * @param {string} nodeModulesDir 例如 `<profileDir>/node_modules`
 * @returns {Promise<string[]>} 包名数组（去重、排序；读不到就 `[]`）
 */
export async function listInstalledPackages(nodeModulesDir) {
  let entries = []
  try {
    entries = await readdir(nodeModulesDir, { withFileTypes: true })
  } catch {
    // 没有 node_modules（或没权限）→ 没有已安装的包，不是错误
    return []
  }

  const found = new Set()
  for (const entry of entries) {
    const name = entry.name
    // 跳过 `.` 开头的一切（`.bin` / `.pnpm` / `.modules.yaml` / `.ignored` …）：
    // 它们都不是包目录。`.bin` 与 `.pnpm` 再显式写一遍，是为了让"这两个必须跳过"一眼可见。
    if (!name || name.startsWith('.')) continue
    if (name === '.bin' || name === '.pnpm') continue

    // 软链也算：pnpm 的包就是软链，readFile 会跟进去
    const isDirLike = entry.isDirectory() || entry.isSymbolicLink()
    if (!isDirLike) continue

    if (name.startsWith('@')) {
      // scoped：`@scope/` 下每个子目录算一个包名 `@scope/name`
      let scoped = []
      try {
        scoped = await readdir(path.join(nodeModulesDir, name), { withFileTypes: true })
      } catch {
        continue // 读不到这个 scope 目录 → 整个 scope 不计入
      }
      for (const child of scoped) {
        if (!child.name || child.name.startsWith('.')) continue
        if (!(child.isDirectory() || child.isSymbolicLink())) continue
        const full = `${name}/${child.name}`
        if (await hasReadablePackageJson(path.join(nodeModulesDir, name, child.name))) found.add(full)
      }
      continue
    }

    if (await hasReadablePackageJson(path.join(nodeModulesDir, name))) found.add(name)
  }

  return [...found].sort()
}

/**
 * 这个包目录里有没有一份**能解析的** `package.json`（"装得出来"的最小证据）。
 *
 * 只验"能读到 + 是合法 JSON 对象"，不校验 name/version —— 名字以目录名为准，
 * 因为 bundles 里写的就是包名，而包名与目录名在 node_modules 里必须一致。
 *
 * @param {string} pkgDir
 * @returns {Promise<boolean>}
 */
async function hasReadablePackageJson(pkgDir) {
  try {
    const text = await readFile(path.join(pkgDir, 'package.json'), 'utf8')
    const parsed = JSON.parse(text)
    return Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    return false
  }
}

/**
 * 列出 profile 目录里**真正的 patch 备份**（`cordis.patch.yml.bak-*`）。
 *
 * ## 2026-11-21 事故：这里曾经接受 `cordis.patch.yml.` 开头的**任何**文件
 *
 * 结果把 `cordis.patch.yml.commandcode-goat-<hash>.json`（那是 goat 插件的**状态 JSON**，
 * 不是 YAML patch）当成了"最新最大的备份"恢复回去 →
 * 宿主启动时报 `overlay ... must be a top-level YAML array of loader patch entries` →
 * **DSH 直接打不开**（连"关掉所有插件"都救不了，因为坏的是 patch 文件本身）。
 *
 * 所以这里收窄成两条硬规矩：
 *   1. 只认 `cordis.patch.yml.bak-*` 这一个形状（崩溃保护与自愈都按它命名）；
 *   2. 内容必须以 YAML 数组开头（`-` 或 `[`）—— 读出来验一遍，不看扩展名猜。
 */
export async function listPatchBackups(dir) {
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    // 只认 .bak-*；`.json` / `.recovered-*` / `.sim-full` 等一律不碰
    if (!/^cordis\.patch\.yml\.bak-/.test(entry.name)) continue
    try {
      const info = await stat(path.join(dir, entry.name))
      found.push({ name: entry.name, size: info.size, mtimeMs: info.mtimeMs })
    } catch {
      // 读不到就跳过：备份的价值是"能用"，统计准确与否不重要
    }
  }
  return found.sort((left, right) => right.mtimeMs - left.mtimeMs)
}

/**
 * 判断一段文本是不是"看起来像 patch 列表"（**兼容旧调用方**，判据已换成结构校验）。
 *
 * 2026-11-21 之后真正的闸门是 `isValidPatchList()`（见 `src/yaml.js`）：
 * 只看首行会放过 `---` / `- foo` / `[1,2,3]` / markdown 列表 / 被截断的 patch，
 * 那些写进 profile 都会让宿主启动即抛错。这里保留一个布尔包装，
 * 只为不打断仍在 import 它的调用方与单测。
 *
 * @param {string} text
 * @returns {boolean}
 */
export function looksLikePatchList(text) {
  return isValidPatchList(text).ok
}

/**
 * 列出 profile 的 `package.json.bak-*` 备份（自愈恢复 bundles 的**主来源**）。
 *
 * 为什么不用清单文件：清单在 `<DSH_HOME>/crash-guard/manifest.json`，
 * 那是"另一份需要维护的真相"——2026-11-21 它不存在，于是恢复 bundles 那一步
 * 拿到空列表、什么都没写（profile 一直停在 2 个 bundle）。备份是本机真实历史，
 * 不需要任何人维护，所以以它为准。
 */
export async function listPackageBackups(dir) {
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (!/^package\.json\.bak-/.test(entry.name)) continue
    try {
      const text = await readFile(path.join(dir, entry.name), 'utf8')
      const pkg = JSON.parse(text)
      const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
      if (!bundles.length) continue
      const info = await stat(path.join(dir, entry.name))
      found.push({ name: entry.name, bundles, size: info.size, mtimeMs: info.mtimeMs })
    } catch {
      // 坏备份跳过：恢复的价值是"能用"，不是"数量多"
    }
  }
  return found.sort((left, right) => right.bundles.length - left.bundles.length || right.mtimeMs - left.mtimeMs)
}

/**
 * 从 `package.json.bak-*` 里挑出**最完整**的那一份 bundles。
 *
 * 判据是"bundle 最多"，不是"最新"——崩溃发生后会连续写好几个快照，
 * 最新的那个往往正是被摘过的。同数量时取更新的。
 *
 * @param {Array<{ bundles: string[], mtimeMs: number }>} backups
 * @returns {{ name: string, bundles: string[], size: number, mtimeMs: number } | null}
 */
export function pickBestPackageBackup(backups) {
  const list = (Array.isArray(backups) ? backups : []).filter((item) => item && Array.isArray(item.bundles))
  if (!list.length) return null
  return [...list].sort((left, right) => right.bundles.length - left.bundles.length || right.mtimeMs - left.mtimeMs)[0]
}

/** 时间戳后缀（与崩溃保护的 `.bak-<时间戳>` 同形，但带 `heal-` 前缀便于区分）。 */
function stamp(now = Date.now()) {
  return new Date(now).toISOString().replace(/[:.]/g, '-')
}

/**
 * 把 `bundles` 写回 profile 的 `package.json`。
 *
 * 只**新增**缺失的包、不删除任何现有项——少一个包可能是使用者故意的。
 *
 * @returns {Promise<{ changed: boolean, added: string[], error?: string }>}
 */
export async function restoreBundles({ pkgPath, pkg, wanted }) {
  if (!pkg || !Array.isArray(wanted) || !wanted.length) return { changed: false, added: [] }
  const current = Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  const added = wanted.filter((name) => !current.includes(name))
  if (!added.length) return { changed: false, added: [] }
  const next = {
    ...pkg,
    dsh: { ...(pkg.dsh ?? {}), profile: { ...(pkg.dsh?.profile ?? {}), bundles: [...current, ...added] } },
  }
  try {
    await copyFile(pkgPath, `${pkgPath}.bak-heal-${stamp()}`)
    const tmp = `${pkgPath}.heal-tmp`
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await rename(tmp, pkgPath)
    return { changed: true, added }
  } catch (error) {
    return { changed: false, added: [], error: String(error?.message || error) }
  }
}

/**
 * 用备份恢复 `cordis.patch.yml`。
 *
 * **先备份现状**再覆盖（哪怕现状是个空壳），这样人工还能回滚到"崩溃后的样子"去取证。
 * 现状**不存在**（被删了而不是被改名）时跳过备份直接写 —— 否则 `copyFile` 抛 ENOENT，
 * 整个恢复会失败，而"文件被删"恰恰是最该恢复的现场。
 *
 * ## 恢复前必须先验内容（2026-11-21 事故的教训）
 *
 * 只靠文件名挑备份是不够的 —— 见 `listPatchBackups` 的注释。
 * 这里在写盘前用 `isValidPatchList()` **真的验一遍结构**：
 * 不是"顶层 YAML 数组 + 每个条目是 mapping"就直接失败返回，
 * 绝不把坏文件写进 profile（那会让 DSH 打不开）。
 *
 * ## 写后复核（最后一道保险）
 *
 * 写完再读回来验一次。复核失败就**立刻用刚才那份 `.bak-heal-*` 恢复回去**，
 * 并把原因放进 `error` —— 宁可回到"崩溃后的样子"，也不能留下一个打不开的 profile。
 *
 * @param {{ patchPath: string, backupName: string }} input
 * @returns {Promise<{ changed: boolean, error?: string }>}
 */
export async function restorePatch({ patchPath, backupName }) {
  try {
    const dir = path.dirname(patchPath)
    const source = path.join(dir, backupName)
    const text = await readFile(source, 'utf8')

    const check = isValidPatchList(text)
    if (!check.ok) {
      return {
        changed: false,
        error: `${backupName} 不是 YAML patch 列表（${check.reason}），拒绝写进 profile`,
      }
    }
    // 形状合法但零条目（`[]`）也要拒：恢复成空配置等于配置全丢。
    // 注意 `[]` 本身是宿主认可的合法形状（模板就是它），所以这条闸门在**调用方**这里，
    // 不在 `isValidPatchList()` 里 —— 体检（doctor）必须接受 `[]`。
    if (check.entries === 0) {
      return {
        changed: false,
        error: `${backupName} 是空 patch 列表（0 个条目），恢复它等于配置全丢，拒绝写进 profile`,
      }
    }

    // 现状存在才备份；不存在就跳过（ENOENT 不该让整个恢复失败）
    let backupPath = null
    try {
      await stat(patchPath)
      backupPath = `${patchPath}.bak-heal-${stamp()}`
      await copyFile(patchPath, backupPath)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      backupPath = null
    }

    const tmp = `${patchPath}.heal-tmp`
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, patchPath)

    // 写后复核：读回来再验一次，失败就用刚才那份备份回滚
    const after = isValidPatchList(await readFile(patchPath, 'utf8'))
    if (!after.ok) {
      let rollback = '写之前 cordis.patch.yml 不存在，没有可回滚的备份'
      if (backupPath) {
        try {
          await copyFile(backupPath, patchPath)
          rollback = `已用 ${path.basename(backupPath)} 回滚`
        } catch (error) {
          rollback = `回滚失败：${String(error?.message || error)}`
        }
      }
      return { changed: false, error: `写后复核失败（${after.reason}），${rollback}` }
    }

    return { changed: true }
  } catch (error) {
    return { changed: false, error: String(error?.message || error) }
  }
}
