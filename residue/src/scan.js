/**
 * 审计：按设计文档（`设计文档` 第三节）的那张分档表，把磁盘上的东西逐档找出来。
 *
 * 三条贯穿全文件的原则：
 * 1. **只有能证明是垃圾的才进"安全"档**（断链、超出保留数的安装日志）。
 * 2. **拿不准就只报告**（"孤儿数据目录"只能进"需确认"——目录名与包名的对应只是启发式）。
 * 3. **"不在 dependencies 里"推不出"没人要"**——profile 用的是 `nodeLinker: hoisted`，
 *    顶层 `node_modules` 里也有被提升上来的传递依赖。那条必须留在"需确认"。
 */
import { statSync } from 'node:fs'
import { lstat, readFile, readdir, readlink, stat } from 'node:fs/promises'
import path from 'node:path'

import { inventory, ownershipOf } from './inventory-lite.js'

/** 安装日志默认保留最近几个。 */
export const DEFAULT_KEEP_LOGS = 5

/** 统计目录体积时的上限：超过就不再往下数（大目录不值得为审计卡住）。 */
const SIZE_FILE_CAP = 20_000

/**
 * 这个错是不是"文件系统层面的正常意外"。
 * 只有这类才允许被审计跳过——**别的错一律抛出去**，别让一个笔误把整项检查静默关掉。
 */
function isTolerableFsError(error) {
  const code = error?.code
  return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR' || code === 'ELOOP'
}

/**
 * 这个符号链接是不是**断链**（目标已不存在）。
 * Windows 上 junction 也被 Node 当成符号链接，目标通常是绝对路径；相对链接按链接所在目录解析。
 * @returns {Promise<string|undefined>} 断链时返回它指向的目标，否则 undefined
 */
async function danglingTarget(linkPath) {
  let target
  try {
    target = await readlink(linkPath)
  } catch {
    return undefined
  }
  const resolved = path.isAbsolute(target) ? target : path.resolve(path.dirname(linkPath), target)
  try {
    await stat(resolved)
    return undefined
  } catch {
    return resolved
  }
}

/** 一个目录里有多少文件、共多少字节；到上限就停下并说明未数完。 */
async function measure(dir) {
  let files = 0
  let bytes = 0
  const stack = [dir]
  while (stack.length) {
    const current = stack.pop()
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        files += 1
        try {
          bytes += (await stat(full)).size
        } catch {
          // 数不到就算了
        }
        if (files >= SIZE_FILE_CAP) return { files, bytes, truncated: true }
      }
    }
  }
  return { files, bytes, truncated: false }
}

/** 一组绝对路径的最长公共目录前缀（按段比，避免 `drop` 和 `dropbox` 这种假共同前缀）。 */
export function commonAncestor(paths) {
  const lists = paths.map((item) => path.resolve(item).split(path.sep))
  if (!lists.length) return ''
  let common = lists[0]
  for (const segments of lists.slice(1)) {
    let i = 0
    while (i < common.length && i < segments.length && common[i] === segments[i]) i += 1
    common = common.slice(0, i)
    if (!common.length) break
  }
  let joined = common.join(path.sep)
  // Windows 上只共同到盘符时是 `C:`，而 `C:` 表示"C 盘的当前目录"、**不是**合法绝对路径。
  // 这种"根"必须规范化成 `C:\`，否则它会一路传进界面和后面的清理动作里。
  if (/^[A-Za-z]:$/.test(joined)) joined += path.sep
  if (!joined) joined = path.parse(path.resolve(paths[0])).root || path.sep
  return joined
}

/**
 * 断链：`<nodeModules>/<名字>` 与 `<nodeModules>/@scope/<名字>` 两层。
 *
 * **按"复活根"分组报告**。这条是拿真机数据跑出来才改的：本机一次扫出 **247 个**断链，
 * 全都指向同一棵被删掉的源码树。逐条列出来只会刷屏，而它们的共同点才是真正要看的东西——
 * **那棵树如果以后恢复到同一路径，这些链接会自动复活**。
 *
 * 所以每组一条：这一组有多少个、都指向哪个根、以及"删之前先确认那棵树不会再回来"。
 *
 * 只扫两层是因为链接就在那两层；再往深处走是真实包内部，没有我们要找的东西。
 */
async function findDanglingLinks(nodeModules, where) {
  const found = []
  let entries
  try {
    entries = await readdir(nodeModules, { withFileTypes: true })
  } catch {
    return []
  }
  const check = async (full, label) => {
    const target = await danglingTarget(full)
    if (target === undefined) return
    found.push({ path: full, label, target })
  }
  for (const entry of entries) {
    const full = path.join(nodeModules, entry.name)
    if (entry.name.startsWith('@')) {
      let scoped
      try {
        scoped = await readdir(full, { withFileTypes: true })
      } catch {
        continue
      }
      for (const inner of scoped) await check(path.join(full, inner.name), `${entry.name}/${inner.name}`)
      continue
    }
    await check(full, entry.name)
  }
  if (!found.length) return []

  // 按目标根分组：单个链接用它的父目录当"根"，多个就用最长公共前缀
  const groups = new Map()
  for (const link of found) {
    const root = found.length === 1 ? path.dirname(link.target) : commonAncestor(found.map((item) => item.target))
    if (!groups.has(root)) groups.set(root, [])
    groups.get(root).push(link)
  }

  return [...groups.entries()].map(([root, links]) => ({
    tier: 'safe',
    kind: 'dangling-link',
    where,
    path: links[0].path,
    targets: links.map((link) => link.path),
    groupRoot: root,
    count: links.length,
    label: `${where} 里的 ${links.length} 个断链 → ${root}`,
    detail:
      `链接都指向已不存在的 ${root}。` +
      '⚠ 它们不占空间，问题是**看着像装着、其实指不到**（本机曾因此让一个插件在启动时拉不到模块）。' +
      '但**删之前先确认那棵树不会再恢复到同一路径**——恢复的话这些链接会自动复活。',
    samples: links.slice(0, 3).map((link) => link.label),
  }))
}

/** 旧的安装日志：超出保留数的 `operation-*` 目录。 */
async function findOldInstallLogs(profileDir, profile, keep) {
  const logsDir = path.join(profileDir, '.plugin-manager', 'logs')
  let entries
  try {
    entries = await readdir(logsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const operations = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('operation-')) continue
    const full = path.join(logsDir, entry.name)
    let mtime = 0
    let bytes = 0
    try {
      const info = await stat(full)
      mtime = info.mtimeMs
      bytes = (await measure(full)).bytes
    } catch {
      // 读不到就当 0
    }
    operations.push({ path: full, name: entry.name, mtime, bytes })
  }
  operations.sort((a, b) => b.mtime - a.mtime)
  return operations.slice(keep).map((operation) => ({
    tier: 'safe',
    kind: 'old-install-log',
    path: operation.path,
    targets: [operation.path],
    label: `profiles/${profile}/.plugin-manager/logs/${operation.name}`,
    where: profile,
    bytes: operation.bytes,
    detail: `安装日志，保留最近 ${keep} 个之外的可以清`,
  }))
}

/**
 * 最近这么多毫秒内有写入的目录，**不算"没人要"**：可能刚被创建、或插件正在用。
 * 真机审计里 `plugin-guard` / `dsh-remote-ssh` / `edge-dsh-profile` 这些活数据目录
 * 就是因为"名字对不上包名"被判成孤儿的——mtime 是比名字更硬的证据。
 */
const RECENT_WRITE_MS = 7 * 24 * 60 * 60 * 1000

/** 顶层数据目录：谁有主、谁可疑。 */
async function classifyTopLevelDirs(dshHome, inv, now = new Date()) {
  const items = []
  let entries
  try {
    entries = await readdir(dshHome, { withFileTypes: true })
  } catch {
    return items
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const full = path.join(dshHome, entry.name)

    // 本插件自己的目录：里面有隔离区，**绝不能**被当成孤儿自动清掉
    if (entry.name === 'residue') {
      items.push({
        tier: 'confirm',
        kind: 'own-quarantine',
        path: full,
        targets: [full],
        label: entry.name,
        detail: '本插件的隔离区：里面可能还有你尚未还原的东西。要清就先在界面上确认，别让它跟着"孤儿目录"一起被清',
      })
      continue
    }

    const owner = ownershipOf(entry.name, inv)
    if (owner) {
      // 有主的目录不进结果——审计结果里只放"需要你决定的东西"，否则会被淹没
      continue
    }

    const size = await measure(full)
    // 最近 7 天有写入 → 降为"保留"：名字对不上包名只是启发式，mtime 才是"它还在被用"的证据
    let mtimeMs = 0
    try {
      mtimeMs = statSync(full).mtimeMs
    } catch {
      // 读不到 mtime 就按"旧"处理：宁可多报一条需确认，也不把活目录当孤儿
    }
    const recent = mtimeMs > 0 && now.getTime() - mtimeMs < RECENT_WRITE_MS
    items.push({
      tier: recent ? 'keep' : 'confirm',
      kind: size.files === 0 ? 'empty-dir' : 'orphan-data-dir',
      path: full,
      targets: [full],
      label: entry.name,
      bytes: size.bytes,
      files: size.files,
      mtime: mtimeMs ? new Date(mtimeMs).toISOString() : null,
      detail: recent
        ? `最近 7 天内有写入（${new Date(mtimeMs).toISOString()}），可能刚被创建或仍在使用，先保留`
        : size.files === 0
          ? '空目录：不对应任何已装插件，但空目录可能刚被创建，价值也低'
          : `不对应任何已装插件（${size.files} 个文件）。目录名与包名的对应只是**启发式**，所以只能"需确认"`,
    })
  }
  return items
}

/** 名字里带这些后缀的，基本可以断定是"旧副本"。 */
const BACKUP_SUFFIX = /\.(bak|backup|old|orig|save)([-.]|$)/i

/**
 * **崩溃恢复源**：`cordis.patch.yml.bak-*` 与 `package.json.bak-*`。
 *
 * 它们长得像"旧副本"，但其实是宿主/本插件在崩溃前留下的健康快照——
 * 真机审计曾把唯一一份 `cordis.patch.yml.bak-good-*` 与全部 `package.json.bak-*`
 * 归进 `stale-backup`（79 项），搬走后 profile 里 `.bak-*` 剩 0 个，
 * 下次崩溃就**无从恢复**。所以它们**不是残留**，单独标成 `keep`。
 */
const CRASH_RECOVERY_BACKUP = /^(cordis\.patch\.yml|package\.json)\.bak-/i

/**
 * 一个文件名的所有"可能基底"：逐段剥掉尾部的 `.xxx`。
 * `package.json.healthy-123` → `package.json`、`package`。
 */
export function baseNamesOf(name) {
  const names = []
  let current = String(name)
  for (;;) {
    const index = current.lastIndexOf('.')
    if (index <= 0) break
    current = current.slice(0, index)
    names.push(current)
  }
  return names
}

/**
 * 残留的旧副本：`<profile>/<某个文件>.<后缀>`。
 *
 * 判据分两级，**结构判据优先**：
 * 1. 名字剥掉后缀之后**就是同目录里的另一个文件**（`package.json.healthy-123` → `package.json` 在）→ 旧副本。
 * 2. 名字带 `.bak` / `.old` / `.orig` / `.save` 这类后缀，但基底已经不在了 → 也算残留。
 *
 * 为什么要结构判据：一开始只用后缀正则，结果**漏掉了我自己起的 `.healthy-*` 名字**（真机上两个文件）。
 * 列名字永远列不全——**"它是谁的副本"这件事可以从文件系统本身读出来**。
 *
 * 这一类是**真机上跑出来的**：profile 里躺着 9 个这样的文件，有宿主留的，也有开发过程留的。
 * 所以只报告、不自动清：**可能是有意留的手工备份**。
 *
 * ⚠️ `cordis.patch.yml.bak-*` 与 `package.json.bak-*` **不在这里**：它们是崩溃恢复源，
 * 由 {@link CRASH_RECOVERY_BACKUP} 单独标成 `keep`（真机审计曾把唯一健康快照当旧副本搬走）。
 */
async function findStaleBackups(profileDir, profile) {
  const items = []
  let entries
  try {
    entries = await readdir(profileDir, { withFileTypes: true })
  } catch {
    return items
  }
  const files = entries.filter((entry) => entry.isFile())
  const names = new Set(files.map((entry) => entry.name))
  for (const entry of files) {
    // 崩溃恢复源先单独挑出来：它们**不是旧副本**，搬走等于删掉"下次崩溃能恢复"这件事
    if (CRASH_RECOVERY_BACKUP.test(entry.name)) {
      const full = path.join(profileDir, entry.name)
      let bytes = 0
      try {
        bytes = (await stat(full)).size
      } catch {
        // 数不到就算了
      }
      items.push({
        tier: 'keep',
        kind: 'crash-backup',
        path: full,
        targets: [full],
        label: `profiles/${profile}/${entry.name}`,
        where: profile,
        bytes,
        detail: '崩溃恢复源（崩溃前留下的健康快照），**不是残留**：搬走它下次崩溃就无从恢复。保留',
      })
      continue
    }
    const bases = baseNamesOf(entry.name)
    const base = bases.find((candidate) => names.has(candidate))
    const bySuffix = BACKUP_SUFFIX.test(entry.name)
    if (!base && !bySuffix) continue
    const full = path.join(profileDir, entry.name)
    let bytes = 0
    try {
      bytes = (await stat(full)).size
    } catch {
      // 数不到就算了
    }
    items.push({
      tier: 'confirm',
      kind: 'stale-backup',
      path: full,
      targets: [full],
      label: `profiles/${profile}/${entry.name}`,
      where: profile,
      bytes,
      base,
      detail: base
        ? `**${base} 的旧副本**。它可能是有意留的（改配置前的手工备份），所以只报告、不自动清`
        : '旧备份文件（基底文件已不在）。可能是有意留的，所以只报告、不自动清',
    })
  }
  return items
}

/**
 * `node_modules` 里的**空壳目录**：一个目录里什么都没有。
 *
 * 这一类是"**清理本身制造出来的残留**"：把断链搬走之后，`@scope` 那种作用域目录就空了
 * （真机实测：搬走 247 条断链后留下 11 个空的 `@babel` / `@deepseek-ai` / … 目录）。
 * 所以审计必须在清理之后再跑一遍——否则这个工具就在制造它要清的问题。
 *
 * 档位是"需确认"：空目录可能刚被创建，价值也低，不值得为它冒险自动清。
 */
export async function findEmptyPackageDirs(dshHome, profile) {
  const items = []
  const root = profile
    ? path.join(dshHome, 'profiles', profile, 'node_modules')
    : path.join(dshHome, 'profiles', 'node_modules')
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return items
  }
  const consider = async (full, label) => {
    let inner
    try {
      // **必须先排掉链接**：一个指向空目录的 junction（`readdir` 会跟随它）看起来就像"空壳目录"，
      // 但它是能用的依赖链接，不是空壳。这条在测试里被抓到过（`dsh-still-there` 被误报）。
      const info = await lstat(full)
      if (info.isSymbolicLink()) return
      if (!info.isDirectory()) return
      inner = await readdir(full)
    } catch (error) {
      // ⚠️ **只容忍文件系统层面的错**（读不到、不是目录）。别的错一律抛出去——
      // 否则一个笔误（例如忘了 import `lstat`）会被这里静默吞掉，整个检查悄悄失效、
      // 而所有测试与使用者都只会看到"没发现残留"。这个坑真被踩过一次。
      if (isTolerableFsError(error)) return
      throw error
    }
    if (inner.length) return
    items.push({
      tier: 'confirm',
      kind: 'empty-dir',
      path: full,
      targets: [full],
      label,
      where: profile ? `profiles/${profile}/node_modules` : 'profiles/node_modules',
      files: 0,
      bytes: 0,
      detail: '空目录：它自己什么都不装。**清理搬走里面的链接之后常常会留下这种空壳**，所以清完要再审计一遍',
    })
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const full = path.join(root, entry.name)
    if (entry.name.startsWith('@')) {
      let scoped
      try {
        scoped = await readdir(full, { withFileTypes: true })
      } catch {
        continue
      }
      if (!scoped.length) {
        await consider(full, `${entry.name}/`)
        continue
      }
      for (const inner of scoped) {
        if (inner.isDirectory() && !inner.isSymbolicLink()) await consider(path.join(full, inner.name), `${entry.name}/${inner.name}`)
      }
      continue
    }
    await consider(full, entry.name)
  }
  return items
}

/** profile 里"看起来像插件、却不在依赖表里"的条目。 */
async function findSuspiciousPackages(dshHome, profile, manifest) {
  const items = []
  // ⚠️ 必须并入 `dsh.profile.bundles`：官方内置包与它们的传递依赖本来就不在 dependencies 里
  // （真机审计因此把 `@deepseek-ai/dsh-sandbox` 这类活依赖当成了"没人要的包"）。
  const declared = new Set([
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...(manifest.bundles ?? []),
  ])
  const nodeModules = path.join(dshHome, 'profiles', profile, 'node_modules')
  let entries
  try {
    entries = await readdir(nodeModules, { withFileTypes: true })
  } catch {
    return items
  }
  const looksLikePlugin = (name) => /(^|[/@-])dsh([-/]|$)/i.test(name) || /^@[^/]+\/dsh-/i.test(name)
  const push = (name, full) => {
    if (declared.has(name) || !looksLikePlugin(name)) return
    items.push({
      tier: 'confirm',
      kind: 'undeclared-package',
      path: full,
      targets: [full],
      label: `${profile}: ${name}`,
      where: profile,
      detail: '看起来是插件包，但不在这个 profile 的依赖表里。⚠️ **不能据此认定没人要**——profile 用的是 nodeLinker: hoisted，顶层 node_modules 里也会有被提升上来的传递依赖',
    })
  }
  for (const entry of entries) {
    const full = path.join(nodeModules, entry.name)
    if (entry.name.startsWith('@')) {
      let scoped
      try {
        scoped = await readdir(full, { withFileTypes: true })
      } catch {
        continue
      }
      for (const inner of scoped) push(`${entry.name}/${inner.name}`, path.join(full, inner.name))
      continue
    }
    push(entry.name, full)
  }
  return items
}

/**
 * 审计一个 `$DSH_HOME`。
 *
 * @param {string} dshHome
 * @param {{ keepLogs?: number, now?: Date }} [options]
 * @returns {Promise<{ generatedAt: string, home: string, inventory: {profiles: string[], packages: number}, items: object[], counts: Record<string, number> }>}
 */
export async function scanResidue(dshHome, { keepLogs = DEFAULT_KEEP_LOGS, now = new Date() } = {}) {
  const inv = await inventory(dshHome)
  const items = []

  // ① 断链：先 profile 自己的 node_modules，再共享的 profiles/node_modules
  for (const profile of inv.profiles) {
    items.push(...await findDanglingLinks(path.join(dshHome, 'profiles', profile, 'node_modules'), `profiles/${profile}/node_modules`))
  }
  items.push(...await findDanglingLinks(path.join(dshHome, 'profiles', 'node_modules'), 'profiles/node_modules'))

  // ② 旧安装日志
  for (const profile of inv.profiles) {
    items.push(...await findOldInstallLogs(path.join(dshHome, 'profiles', profile), profile, keepLogs))
  }

  // ③ 残留的备份文件（`*.bak-*`）
  for (const profile of inv.profiles) {
    items.push(...await findStaleBackups(path.join(dshHome, 'profiles', profile), profile))
  }

  // ④ 顶层数据目录（有主的不进结果；最近 7 天有写入的降为 keep）
  items.push(...await classifyTopLevelDirs(dshHome, inv, now))

  // ⑤ 可疑的包条目
  for (const profile of inv.profiles) {
    items.push(...await findSuspiciousPackages(dshHome, profile, inv.perProfile[profile]))
  }

  // ⑥ node_modules 里的空壳目录（常常是上次清理留下的）
  items.push(...await findEmptyPackageDirs(dshHome, undefined))
  for (const profile of inv.profiles) {
    items.push(...await findEmptyPackageDirs(dshHome, profile))
  }

  // 排序：先按档位（安全 → 需确认），同档位按体积大的在前——先看占地方的
  const order = { safe: 0, confirm: 1, keep: 2 }
  items.sort((a, b) => (order[a.tier] - order[b.tier]) || ((b.bytes ?? 0) - (a.bytes ?? 0)) || a.label.localeCompare(b.label))

  const counts = { safe: 0, confirm: 0, keep: 0 }
  for (const item of items) counts[item.tier] = (counts[item.tier] ?? 0) + 1

  return {
    generatedAt: now.toISOString(),
    home: dshHome,
    inventory: { profiles: inv.profiles, packages: inv.packages.size },
    items,
    counts,
  }
}

/** 把审计结果汇总成一句人话（工具与界面共用）。 */
export function summarizeAudit(audit) {
  const safe = audit.items.filter((item) => item.tier === 'safe')
  const confirm = audit.items.filter((item) => item.tier === 'confirm')
  const byKind = new Map()
  for (const item of audit.items) byKind.set(item.kind, (byKind.get(item.kind) ?? 0) + 1)
  const bytes = safe.reduce((sum, item) => sum + (item.bytes ?? 0), 0)
  // 断链按组报，所以"多少项"和"多少条链接"是两个数——两个都要给，否则会让人以为只有几条
  const danglingItems = audit.items.filter((item) => item.kind === 'dangling-link')
  const danglingLinks = danglingItems.reduce((sum, item) => sum + (item.count ?? item.targets?.length ?? 0), 0)
  return {
    profiles: audit.inventory.profiles.length,
    packages: audit.inventory.packages,
    safeCount: safe.length,
    confirmCount: confirm.length,
    reclaimableBytes: bytes,
    danglingGroups: danglingItems.length,
    danglingLinks,
    byKind: [...byKind.entries()].map(([kind, count]) => `${kind}=${count}`).join(' '),
  }
}
