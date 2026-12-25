/**
 * 「健康快照」：在配置**健康**的时候主动存一份合格备份。
 *
 * ## 为什么需要这个（2026-11-21 实测）
 *
 * 宿主崩溃时有个 `sanitizeProfile()` 会做两件事：
 *   1. 把 `cordis.patch.yml` 改名成 `.bak-<时间戳>`；
 *   2. 放一个**只有几行的空壳**（实测 661 / 1390 字节）。
 *
 * `crash-guard` 已有自愈（`pickBestBackup` 只会挑 ≥ 6000 字节的备份）。但查过本机
 * 那一刻的目录后发现问题：**所有 `.bak-*` 都只有 217~1407 字节，一份合格备份都没有**。
 * 于是自愈跑完后只能写一句「没有可用的 patch 备份（不猜、不造）」——**救不回来**。
 *
 * 根因不是自愈逻辑错，而是**没有任何人在配置健康时留过合格副本**。
 * 所以这里补的就是那一环：健康 → 存一份；不健康 → 什么都不做。
 *
 * ## 四条边界
 *
 * 1. **只在健康时存**：结构合法（`isValidPatchList`）+ 条目数 ≥ `minEntries`
 *    + 字节数 ≥ `PATCH_MIN_BYTES` 才存。在残壳上再存一份，等于把坏东西固化成
 *    "最新备份"，比不存更糟。
 *    **只靠字节数是不够的**（2026-11-21 审计）：一份 7134 字节、尾部停在半截的
 *    截断 patch 也能过"≥ 6000 字节 + ≥ 2 条"的老判据，被存成 `.bak-good-*`；
 *    崩溃后自愈把它写回 `cordis.patch.yml`，宿主报 `must be a top-level YAML array`，
 *    **DSH 直接打不开**，而且这次连退路都没有（"最好的备份"就是那份坏文件）。
 *    所以判据必须落到**结构**上，不能只看大小。
 * 2. **用 `.bak-good-` 前缀，但格式仍匹配 `cordis.patch.yml.bak-*`**：这样
 *    `listPatchBackups` / `pickBestBackup` **一行都不用改**就能选中它（它们的判据是
 *    文件名前缀 + 字节数，不关心中间那段叫什么）。
 * 3. **内容不变就不重复存**：按内容哈希去重，否则每分钟检查一次会把目录刷满。
 * 4. **bundles 也要留一份**：只恢复 `cordis.patch.yml` 不够——`package.json` 里的
 *    `dsh.profile.bundles` 少几个包，插件就是静默消失（2026-11-21 实测：历史备份
 *    44 个 bundle，当前 52 个，差集 8 个永远回不来，因为 `manifest.json` 不存在）。
 *    所以健康时顺手把 `package.json` 也存成 `package.json.bak-good-*`，
 *    让 `listPackageBackups` / `pickBestPackageBackup` 能直接选中它。
 */
import { copyFile, readFile, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { PATCH_MIN_BYTES } from './heal.js'
import { isValidPatchList } from './yaml.js'

/** 健康快照的文件名前缀（仍落在 `cordis.patch.yml.bak-*` 这个形状里）。 */
export const GOOD_PREFIX = 'cordis.patch.yml.bak-good-'

/** bundles 健康快照的文件名前缀（仍落在 `package.json.bak-*` 这个形状里）。 */
export const GOOD_BUNDLES_PREFIX = 'package.json.bak-good-'

/** 默认保留几份健康快照。30 份 × 36 KB ≈ 1 MB，完全不心疼。 */
export const KEEP_DEFAULT = 30

/** 默认保留几份 bundles 快照。10 份 × 几 KB，更不心疼。 */
export const KEEP_BUNDLES_DEFAULT = 10

/**
 * 数条目：`cordis.patch.yml` 是「顶层 YAML 数组」，每条配置占一个**顶层列表项**。
 *
 * 判据是**行首没有缩进、以 `-` 开头、后面跟空白或直接结束**：
 *   - `- id: xxx`   ✓（最常见的写法）
 *   - `- insert:`   ✓（全局 patch 的写法，老正则 `/^- id: /` 会漏成 0 条）
 *   - `-  id: xxx`  ✓（两个空格，YAML 合法，老正则同样漏）
 *   - `-`           ✓（空列表项，YAML 合法）
 *   - `  - id: fake` ✗（缩进里的是配置内容，不是顶层条目）
 *   - `---`         ✗（文档分隔符，`-` 后面不是空白）
 *
 * 为什么不用 YAML 解析：这个文件里允许 `!!js` 表达式（宿主文档明写），
 * 用普通 YAML 解析器读会抛或读错；而"有多少条配置"用行计数就够准确了，
 * 且对坏文件（半截、空壳）天然安全。
 *
 * @param {string} text
 * @returns {number}
 */
export function countEntries(text) {
  if (typeof text !== 'string' || text === '') return 0
  let n = 0
  for (const line of text.split('\n')) {
    if (/^-(?:\s|$)/.test(line)) n += 1
  }
  return n
}

/** 内容哈希：用来判断"这份配置我是不是已经存过了"。 */
export function hashText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

/**
 * 时间戳后缀（带**毫秒**）。
 *
 * 只精确到秒时，同一秒内连续存两份会写到同一个文件名，后一份把前一份覆盖掉——
 * 保留份数就永远到不了上限（测试里踩到了）。
 */
function stampName(now) {
  return new Date(now()).toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-').replace('Z', '')
}

/**
 * 判断当前配置够不够格存一份健康快照。
 *
 * 顺序：空 → 字节数 → **结构** → 条目数。
 * 结构放在条目数之前：一份截断的 patch 条目数可能够，但结构已经坏了，
 * 报"结构不合法"比报"条目数不够"更接近真相。
 *
 * @param {{ text?: string, minEntries?: number }} input
 * @returns {{ healthy: boolean, entries: number, bytes: number, reason: string }}
 */
export function judgeHealth({ text = '', minEntries = 2 } = {}) {
  const bytes = Buffer.byteLength(text, 'utf8')
  const entries = countEntries(text)
  if (!text) return { healthy: false, entries, bytes, reason: '文件读不到或为空' }
  if (bytes < PATCH_MIN_BYTES) {
    return { healthy: false, entries, bytes, reason: `${bytes} 字节 < ${PATCH_MIN_BYTES}（疑似空壳）` }
  }
  const structure = isValidPatchList(text)
  if (!structure?.ok) {
    return { healthy: false, entries, bytes, reason: `结构不合法：${structure?.reason || '未知原因'}` }
  }
  if (entries < minEntries) {
    return { healthy: false, entries, bytes, reason: `只有 ${entries} 条配置（< ${minEntries}）` }
  }
  return { healthy: true, entries, bytes, reason: 'ok' }
}

/** 列出已有的健康快照（新的在前）。 */
export async function listGoodSnapshots(dir) {
  try {
    const names = await readdir(dir)
    return names
      .filter((name) => name.startsWith(GOOD_PREFIX))
      .sort()
      .reverse()
  } catch {
    return []
  }
}

/** 列出已有的 bundles 健康快照（新的在前）。 */
export async function listGoodBundleSnapshots(dir) {
  try {
    const names = await readdir(dir)
    return names
      .filter((name) => name.startsWith(GOOD_BUNDLES_PREFIX))
      .sort()
      .reverse()
  } catch {
    return []
  }
}

/**
 * 必要时存一份健康快照。
 *
 * @param {object} input
 * @param {string} input.patchPath `cordis.patch.yml` 的绝对路径
 * @param {string} [input.pkgPath] profile 的 `package.json` 路径；给了就顺手存一份 bundles 快照
 * @param {number} [input.minEntries] 最少条目数
 * @param {number} [input.keep] 保留份数
 * @param {number} [input.keepBundles] bundles 快照保留份数
 * @param {() => number} [input.now] 时间源（测试注入）
 * @returns {Promise<{ saved: boolean, reason: string, name?: string, entries?: number, bytes?: number, bundles?: object }>}
 *   **永不抛**：任何 IO 失败都变成 `saved:false` + reason。
 */
export async function snapshotIfHealthy({
  patchPath,
  pkgPath,
  minEntries = 2,
  keep = KEEP_DEFAULT,
  keepBundles = KEEP_BUNDLES_DEFAULT,
  now = Date.now,
}) {
  try {
    let text
    try {
      text = await readFile(patchPath, 'utf8')
    } catch (error) {
      return { saved: false, reason: `读不到 cordis.patch.yml：${error?.message || error}` }
    }

    const health = judgeHealth({ text, minEntries })
    if (!health.healthy) return { saved: false, reason: health.reason, entries: health.entries, bytes: health.bytes }

    // bundles 快照与 patch 快照**各自去重**：patch 内容没变不代表 bundles 没变，
    // 所以这一步放在 patch 的"内容相同就早退"之前。
    let bundles
    if (pkgPath) bundles = await snapshotBundles({ pkgPath, keep: keepBundles, now })

    const dir = path.dirname(patchPath)
    const hash = hashText(text)

    // 去重：拿最新一份健康快照比内容。相同就不再写——否则每分钟检查一次会把目录刷满。
    const existing = await listGoodSnapshots(dir)
    if (existing.length > 0) {
      try {
        const newest = await readFile(path.join(dir, existing[0]), 'utf8')
        if (hashText(newest) === hash) {
          return { saved: false, reason: '内容与最新快照相同', entries: health.entries, bytes: health.bytes, bundles }
        }
      } catch {
        /* 最新那份读不出来就当作"不同"，继续存新的 */
      }
    }

    const name = `${GOOD_PREFIX}${stampName(now)}`
    try {
      await copyFile(patchPath, path.join(dir, name))
    } catch (error) {
      return {
        saved: false,
        reason: `写快照失败：${error?.message || error}`,
        entries: health.entries,
        bytes: health.bytes,
        bundles,
      }
    }

    // 只删**我们自己**的旧快照；崩溃保护留下的 `.bak-<时间戳>` 一律不碰。
    const all = await listGoodSnapshots(dir)
    if (all.length > keep) {
      for (const old of all.slice(keep)) {
        try {
          await unlink(path.join(dir, old))
        } catch {
          /* 删不掉不影响本次快照 */
        }
      }
    }

    return { saved: true, reason: 'ok', name, entries: health.entries, bytes: health.bytes, bundles }
  } catch (error) {
    // 兜底：这个插件绝不能因为快照失败而影响宿主。
    return { saved: false, reason: `意外错误：${error?.message || error}` }
  }
}

/**
 * 必要时存一份 bundles 健康快照：`package.json.bak-good-<时间戳>`。
 *
 * 为什么文件名必须落在这个形状里：`listPackageBackups()` 的判据是
 * `/^package\.json\.bak-/` + "能解析出非空 `dsh.profile.bundles`"，
 * 所以 `package.json.bak-good-*` 会被它直接选中，`pickBestPackageBackup()`
 * 一行都不用改。
 *
 * 去重按 **bundles 的内容**（不是整个 package.json 的字节）：版本号、脚本这些
 * 字段变了不影响"要恢复哪些包"，没必要因此多存一份。
 *
 * @param {object} input
 * @param {string} input.pkgPath profile 的 `package.json` 绝对路径
 * @param {number} [input.keep] 保留份数
 * @param {() => number} [input.now] 时间源（测试注入）
 * @returns {Promise<{ saved: boolean, reason: string, name?: string, count?: number }>}
 *   **永不抛**：任何 IO 失败都变成 `saved:false` + reason。
 */
export async function snapshotBundles({ pkgPath, keep = KEEP_BUNDLES_DEFAULT, now = Date.now }) {
  try {
    let text
    try {
      text = await readFile(pkgPath, 'utf8')
    } catch (error) {
      return { saved: false, reason: `读不到 package.json：${error?.message || error}` }
    }

    let pkg
    try {
      pkg = JSON.parse(text)
    } catch (error) {
      return { saved: false, reason: `package.json 不是合法 JSON：${error?.message || error}` }
    }

    const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
    if (!bundles.length) return { saved: false, reason: 'package.json 里没有 dsh.profile.bundles' }

    const dir = path.dirname(pkgPath)
    const hash = hashText(JSON.stringify(bundles))

    // 去重：与最新一份 bundles 快照比内容。
    const existing = await listGoodBundleSnapshots(dir)
    if (existing.length > 0) {
      try {
        const newest = JSON.parse(await readFile(path.join(dir, existing[0]), 'utf8'))
        const newestBundles = Array.isArray(newest?.dsh?.profile?.bundles) ? newest.dsh.profile.bundles : []
        if (hashText(JSON.stringify(newestBundles)) === hash) {
          return { saved: false, reason: '内容与最新快照相同', count: bundles.length }
        }
      } catch {
        /* 最新那份读不出来就当作"不同"，继续存新的 */
      }
    }

    const name = `${GOOD_BUNDLES_PREFIX}${stampName(now)}`
    try {
      // 整份复制：快照本身仍是一份合法 package.json，人工也能直接看。
      await copyFile(pkgPath, path.join(dir, name))
    } catch (error) {
      return { saved: false, reason: `写快照失败：${error?.message || error}` }
    }

    // 只删**我们自己**的旧快照；崩溃保护 / 自愈留下的 `package.json.bak-<时间戳>`
    // 与 `package.json.bak-heal-*` 一律不碰。
    const all = await listGoodBundleSnapshots(dir)
    if (all.length > keep) {
      for (const old of all.slice(keep)) {
        try {
          await unlink(path.join(dir, old))
        } catch {
          /* 删不掉不影响本次快照 */
        }
      }
    }

    return { saved: true, reason: 'ok', name, count: bundles.length }
  } catch (error) {
    return { saved: false, reason: `意外错误：${error?.message || error}` }
  }
}
