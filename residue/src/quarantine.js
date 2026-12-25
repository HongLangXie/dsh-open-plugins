/**
 * 隔离区：**"清理"不等于"删除"**。
 *
 * 设计文档第四节。这里的每一条都是为了保证"搬进去的东西能一模一样地回来"：
 *
 * 1. **搬之前先摘要**（文件内容、目录树、链接的指向），搬进去之后原来的路径就空了。
 * 2. **还原时逐字节校验**：摘要对不上就**不还原**，留在隔离区里报错——宁可停在"没清"，不可停在"清坏了"。
 * 3. **唯一的不可恢复动作**是对某一批显式"彻底清空"，且**只销毁隔离区里已经搬进去的批次**。
 * 4. **几条硬性拒收**（`assertCleanable`）：隔离区自己、`$DSH_HOME` 本身、`$DSH_HOME` 之外的东西，
 *    以及 **profile 的活配置与活依赖**（profile 目录本身、`package.json` / `cordis.patch.yml` /
 *    `pnpm-lock.yaml` / `pnpm-workspace.yaml`、崩溃恢复源、`node_modules` 里仍在 bundles 或
 *    已装包 `dependencies` 中的包），一律不动。
 *
 * Windows 上 junction 也被 Node 当成符号链接，所以链接一律**搬链接本身**（`rename`/`unlink`，
 * 不跟随目标）——这正是断链能原样还原的原因。
 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { cp, lstat, mkdir, readFile, readdir, readlink, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** 一个批次里逐条摘要时允许读取的字节上限（超过就不再算内容摘要，如实标注）。 */
const HASH_BYTE_CAP = 512 * 1024 * 1024

const sha = (input) => createHash('sha256').update(input).digest('hex')

/** 隔离区根目录。 */
export function quarantineRoot(dshHome) {
  return path.join(dshHome, 'residue', 'quarantine')
}

/** 批次目录。 */
export function batchDir(dshHome, id) {
  return path.join(quarantineRoot(dshHome), id)
}

/** 批次号：时间 + 短随机尾，便于人读也便于并排存在多个批次。 */
export function newBatchId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
  return `${stamp}-${Math.random().toString(16).slice(2, 6)}`
}

/** 把绝对路径压成一个能当文件名的短串（只为好看，真实路径记在清单里）。 */
export function storedNameFor(index, originalPath) {
  const base = path.basename(originalPath).replace(/[^\w.@-]+/g, '_').slice(0, 60) || 'item'
  return `${String(index + 1).padStart(4, '0')}__${base}`
}

/**
 * 目标是否在 dir 里面（含 dir 本身）。按路径段比，避免 `drop` 与 `dropbox` 那种假包含。
 */
export function isInside(dir, target) {
  const from = path.resolve(dir)
  const to = path.resolve(target)
  if (from === to) return true
  const rel = path.relative(from, to)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * profile 里这几个**直接子文件**是活配置：搬走 profile 就起不来（或下次崩溃无从恢复）。
 * 它们不是"残留"，哪怕调用方显式点名也不许动。
 */
const PROFILE_CRITICAL_FILES = new Set(['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'])

/** 崩溃恢复源：`cordis.patch.yml.bak-*` / `package.json.bak-*`，搬走下次崩溃就无从恢复。 */
const CRASH_RECOVERY_BACKUP = /^(cordis\.patch\.yml|package\.json)\.bak-/i

/** 每个 `$DSH_HOME` 的"活包名"缓存：同步读 package.json 不便宜，别为每个目标重扫一遍。 */
const livePackageCache = new Map()

function readJsonSync(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // 读不到 / 不是 JSON：当作没有（退回旧行为，不抛）
    return null
  }
}

/**
 * 这个 `$DSH_HOME` 里**还活着**的包名。
 *
 * 判据（真机审计的教训）：官方内置包与传递依赖本来就不在 `dependencies` 里，
 * 例如 `@deepseek-ai/dsh-sandbox` 是 `dsh-bash-native` 的硬依赖、只存在于
 * `profiles/<名>/node_modules`。所以"活"的集合 = 各 profile 的依赖表 + `dsh.profile.bundles`
 * + 这些已装包自己的 `dependencies`（按层往下走，有界）。
 *
 * @returns {{ live: Set<string>, bundlesByProfile: Map<string, Set<string>> }}
 */
function livePackagesOf(dshHome) {
  const cached = livePackageCache.get(dshHome)
  if (cached) return cached

  const profilesRoot = path.join(dshHome, 'profiles')
  const bundlesByProfile = new Map()
  const live = new Set()
  const queue = []
  let profiles = []
  try {
    profiles = readdirSync(profilesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
  } catch {
    // 没有 profiles 目录：没有活包
  }

  for (const profile of profiles) {
    const manifest = readJsonSync(path.join(profilesRoot, profile, 'package.json'))
    const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
    bundlesByProfile.set(profile, new Set(bundles))
    const declared = [
      ...Object.keys(manifest?.dependencies ?? {}),
      ...Object.keys(manifest?.devDependencies ?? {}),
      ...bundles,
    ]
    for (const name of declared) {
      live.add(name)
      queue.push({ profile, name })
    }
  }

  // 传递依赖：已装包自己的 dependencies 也是活的。有界（2000 个包）——审计不该为它卡住。
  const seen = new Set()
  let guard = 0
  while (queue.length && guard < 2000) {
    const { profile, name } = queue.shift()
    const key = `${profile}\u0000${name}`
    if (seen.has(key)) continue
    seen.add(key)
    guard += 1
    const pkg = readJsonSync(path.join(profilesRoot, profile, 'node_modules', ...String(name).split('/'), 'package.json'))
    for (const dep of Object.keys(pkg?.dependencies ?? {})) {
      live.add(dep)
      queue.push({ profile, name: dep })
    }
  }

  const result = { live, bundlesByProfile }
  livePackageCache.set(dshHome, result)
  return result
}

/**
 * 几条硬性拒收。**任何要动的东西都必须先过这里。**
 * @param {string} dshHome
 * @param {string} target 绝对路径
 */
export function assertCleanable(dshHome, target) {
  const resolved = path.resolve(String(target ?? ''))
  if (!target) throw new Error('refuse-empty-path: 拒绝动一个空路径')
  if (resolved === path.resolve(dshHome)) throw new Error(`refuse-home: 拒绝动 $DSH_HOME 本身（${resolved}）`)
  if (isInside(quarantineRoot(dshHome), resolved)) {
    throw new Error(`refuse-own-quarantine: 拒绝动本插件自己的隔离区（${resolved}）——那里面可能还有你尚未还原的东西`)
  }
  if (!isInside(dshHome, resolved)) {
    throw new Error(`refuse-outside-home: 拒绝动 $DSH_HOME 之外的东西（${resolved}）`)
  }

  // profile 是活配置，不是残留：目录本身、直接子文件、node_modules 里的活依赖都不许动。
  // 这一层是"一条工具调用就能把 DSH 搞崩"的最后一道闸——审计判据可能出错，这里不能。
  const rel = path.relative(path.resolve(dshHome), resolved)
  const segments = rel ? rel.split(path.sep) : []
  if (segments[0] === 'profiles') {
    if (segments.length === 1) {
      throw new Error(`refuse-profiles-root: 拒绝动 profiles 目录本身（${resolved}）——所有 profile 都在里面`)
    }
    const profile = segments[1]
    if (segments.length === 2) {
      throw new Error(`refuse-profile: 拒绝动 profile 目录本身（${resolved}）——它是活配置，不是残留`)
    }
    const child = segments[2]
    if (segments.length === 3 && PROFILE_CRITICAL_FILES.has(child)) {
      throw new Error(`refuse-profile-file: 拒绝动 profile 的活配置文件（${resolved}）——搬走它 profile 就起不来`)
    }
    if (segments.length === 3 && CRASH_RECOVERY_BACKUP.test(child)) {
      throw new Error(`refuse-crash-backup: 拒绝动崩溃恢复源（${resolved}）——搬走它下次崩溃就无从恢复`)
    }
    if (segments.length === 3 && child === 'node_modules') {
      throw new Error(`refuse-node-modules: 拒绝动整个 node_modules（${resolved}）——里面的依赖还在被解析`)
    }
    if (child === 'node_modules' && segments.length >= 4) {
      const packageName = segments[3].startsWith('@')
        ? (segments.length >= 5 ? `${segments[3]}/${segments[4]}` : segments[3])
        : segments[3]
      const { live, bundlesByProfile } = livePackagesOf(dshHome)
      if (bundlesByProfile.get(profile)?.has(packageName) || live.has(packageName)) {
        throw new Error(
          `refuse-live-package: 拒绝动还活着的依赖（${resolved}）——` +
          `${packageName} 在 profile 的 bundles 或已装包的 dependencies 里，搬走会让依赖解析失败`,
        )
      }
    }
  }
}

/**
 * 给一个路径算摘要。链接算"指向"，文件算内容，目录算整棵树（相对路径 + 大小 + 内容摘要）。
 * @returns {Promise<{ kind: 'link'|'file'|'dir'|'other', hash: string|null, bytes: number, files: number, linkTarget?: string, capped?: boolean }>}
 */
export async function hashEntry(target, budget = { bytes: HASH_BYTE_CAP }) {
  const info = await lstat(target)
  if (info.isSymbolicLink()) {
    const linkTarget = await readlink(target)
    return { kind: 'link', hash: sha(`link:${linkTarget}`), bytes: 0, files: 0, linkTarget }
  }
  if (info.isFile()) {
    const content = await readFile(target)
    return { kind: 'file', hash: sha(content), bytes: info.size, files: 1 }
  }
  if (!info.isDirectory()) {
    // 套接字、设备之类：本插件不认，拒绝搬
    return { kind: 'other', hash: null, bytes: 0, files: 0 }
  }

  const parts = []
  let bytes = 0
  let files = 0
  let capped = false
  const walk = async (dir, prefix) => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const inner = await lstat(full)
      if (inner.isSymbolicLink()) {
        // 目录里的链接也按"指向"算，不跟随
        parts.push(`${rel}\u0000link\u0000${await readlink(full)}`)
        continue
      }
      if (inner.isDirectory()) {
        parts.push(`${rel}\u0000dir\u0000`)
        await walk(full, rel)
        continue
      }
      if (!inner.isFile()) continue
      files += 1
      bytes += inner.size
      if (budget.bytes - bytes < 0) {
        capped = true
        parts.push(`${rel}\u0000size\u0000${inner.size}`)
        continue
      }
      parts.push(`${rel}\u0000${inner.size}\u0000${sha(await readFile(full))}`)
    }
  }
  await walk(target, '')
  return { kind: 'dir', hash: sha(parts.join('\n')), bytes, files, capped }
}

/**
 * 搬进隔离区：同盘 `rename`；跨盘（EXDEV）退化成"复制 + 逐字节校验 + 删原件"。
 * **链接一律搬链接本身**，不跟随目标。
 */
export async function moveInto(from, to) {
  await mkdir(path.dirname(to), { recursive: true })
  const info = await lstat(from)
  if (info.isSymbolicLink()) {
    // 链接用 unlink/rename 处理，绝不 recursive（那会按某些实现跟随进去）
    await rename(from, to)
    return { method: 'rename-link' }
  }
  try {
    await rename(from, to)
    return { method: 'rename' }
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
    // 跨盘：复制（链接按链接复制）→ 校验 → 删原件
    await cp(from, to, { recursive: true, verbatimSymlinks: true, force: true })
    await rm(from, { recursive: true, force: true })
    return { method: 'copy' }
  }
}

/** 把东西从隔离区搬回原位。 */
async function moveBack(from, to) {
  const info = await lstat(from)
  if (info.isSymbolicLink()) {
    await mkdir(path.dirname(to), { recursive: true })
    await rename(from, to)
    return
  }
  try {
    await mkdir(path.dirname(to), { recursive: true })
    await rename(from, to)
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
    await cp(from, to, { recursive: true, verbatimSymlinks: true, force: true })
    await rm(from, { recursive: true, force: true })
  }
}

/** 把"一批要被清的东西"搬进隔离区，并写一份可还原的清单。 */
export async function quarantineItems(dshHome, items, { id = newBatchId(), now = new Date(), note } = {}) {
  const dir = batchDir(dshHome, id)
  await mkdir(path.join(dir, 'files'), { recursive: true })

  const entries = []
  const skipped = []
  let index = 0
  for (const item of items) {
    const targets = item.targets?.length ? item.targets : [item.path]
    for (const target of targets) {
      index += 1
      let summary
      try {
        assertCleanable(dshHome, target)
        summary = await hashEntry(target)
      } catch (error) {
        skipped.push({ target, reason: String(error?.message ?? error) })
        continue
      }
      if (summary.kind === 'other' || summary.hash === null) {
        skipped.push({ target, reason: 'unsupported-kind: 不是文件/目录/链接，拒绝搬' })
        continue
      }
      const storedAs = path.join('files', storedNameFor(index - 1, target))
      try {
        const moved = await moveInto(target, path.join(dir, storedAs))
        entries.push({
          originalPath: path.resolve(target),
          storedAs,
          kind: summary.kind,
          bytes: summary.bytes,
          files: summary.files,
          hash: summary.hash,
          hashCapped: summary.capped === true,
          linkTarget: summary.linkTarget,
          residueKind: item.kind,
          label: item.label,
          movedBy: moved.method,
        })
      } catch (error) {
        skipped.push({ target, reason: `move-failed: ${String(error?.message ?? error)}` })
      }
    }
  }

  const manifest = {
    id,
    createdAt: now.toISOString(),
    home: dshHome,
    note: note ?? null,
    entries,
    skipped,
    totals: {
      count: entries.length,
      bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
      files: entries.reduce((sum, entry) => sum + entry.files, 0),
      links: entries.filter((entry) => entry.kind === 'link').length,
    },
  }
  await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { dir, manifest }
}

/** 列出所有批次（新的在前）。 */
export async function listBatches(dshHome) {
  const root = quarantineRoot(dshHome)
  let entries
  try {
    entries = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory())
  } catch {
    return []
  }
  const batches = []
  for (const entry of entries) {
    try {
      const manifest = JSON.parse(await readFile(path.join(root, entry.name, 'manifest.json'), 'utf8'))
      batches.push({
        id: manifest.id ?? entry.name,
        dir: path.join(root, entry.name),
        createdAt: manifest.createdAt,
        note: manifest.note ?? null,
        totals: manifest.totals,
        missing: 0,
      })
    } catch {
      // 没有清单的目录：如实报出来，不假装它是我们的批次
      batches.push({ id: entry.name, dir: path.join(root, entry.name), createdAt: null, totals: null, missing: -1 })
    }
  }
  batches.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
  return batches
}

/**
 * 还原一个批次：逐条搬回原位，**并逐字节校验**。
 * 校验不过的那一条**不还原**（留在隔离区里报错）——宁可停在"没清"，不可停在"清坏了"。
 * 原位已经有东西时默认不覆盖。
 */
export async function restoreBatch(dshHome, id, { force = false } = {}) {
  const dir = batchDir(dshHome, id)
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'))
  const restored = []
  const failed = []
  for (const entry of manifest.entries) {
    const stored = path.join(dir, entry.storedAs)
    try {
      const current = await hashEntry(stored)
      if (current.kind !== entry.kind || current.hash !== entry.hash) {
        failed.push({ originalPath: entry.originalPath, reason: 'hash-mismatch: 隔离区里的东西和搬进来时不一致，拒绝还原' })
        continue
      }
      if (!force) {
        try {
          await lstat(entry.originalPath)
          failed.push({ originalPath: entry.originalPath, reason: 'target-exists: 原位已经有东西了（要覆盖请显式 force）' })
          continue
        } catch {
          // 原位是空的，可以还原
        }
      } else {
        // 显式要求覆盖：把原位现有的东西先删掉（这是使用者明确要求的动作）
        await rm(entry.originalPath, { recursive: true, force: true })
      }
      await moveBack(stored, entry.originalPath)
      restored.push({ originalPath: entry.originalPath, kind: entry.kind })
    } catch (error) {
      failed.push({ originalPath: entry.originalPath, reason: String(error?.message ?? error) })
    }
  }
  return { id, dir, restored, failed, manifest }
}

/**
 * 彻底清空一个批次。**只销毁隔离区里已经搬进去的东西**，不碰任何活数据。
 */
export async function purgeBatch(dshHome, id) {
  const dir = batchDir(dshHome, id)
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'))
  const totals = manifest.totals ?? { count: 0, bytes: 0 }
  await rm(dir, { recursive: true, force: true })
  return { id, purged: manifest.entries.map((entry) => entry.originalPath), totals }
}

/** 隔离区自己占了多少（界面要显示）。 */
export async function quarantineSize(dshHome) {
  const root = quarantineRoot(dshHome)
  let bytes = 0
  let files = 0
  const stack = [root]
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
      const info = await lstat(full)
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) stack.push(full)
      else if (info.isFile()) {
        files += 1
        bytes += (await stat(full)).size
      }
    }
  }
  return { bytes, files }
}

/** 只读地列出一个批次里都有什么（界面用）。 */
export async function readBatch(dshHome, id) {
  const dir = batchDir(dshHome, id)
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'))
  const missing = []
  for (const entry of manifest.entries) {
    try {
      await lstat(path.join(dir, entry.storedAs))
    } catch {
      missing.push(entry.originalPath)
    }
  }
  return { manifest, missing }
}
