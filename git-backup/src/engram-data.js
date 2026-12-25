/**
 * engram 长期记忆的数据文件：备份时收进 `engram/`，恢复时写回 `<DSH_HOME>/engram/`。
 *
 * 为什么单独一个文件：`restore.js` 顶在 600 行上限（README.md 1.3），
 * 与 `webview-data.js` 一样把"计划 = 只读、应用 = 只按计划写"的那一半独立出来。
 *
 * 记忆内容住在 `<DSH_HOME>/engram/`，**不进插件仓库**（插件源码可以给别人，记忆不行）；
 * 它跟着配置备份走，换机时从备份恢复：
 *  - `memory.md`：正式记忆（唯一真相）
 *  - `pending.md`：待确认队列
 *  - `archive.md`：归档（只增不删）
 *  - `state.json`：派生元数据（权重/时间/来源），丢了不影响记忆本身
 *
 * 恢复同样遵守"只增不改"：本机已有同名文件时不覆盖，另存 `<名字>.restored-<时间戳>` sidecar。
 */
import path from 'node:path'

import { fileExists, isInside } from './paths.js'

/** 备份树里的目录名（与 `<DSH_HOME>/engram/` 同名，一眼对得上）。 */
export const ENGRAM_DIR = 'engram'

/** 要带的记忆文件；顺序固定（README 文案、统计与测试都按它来）。 */
export const ENGRAM_FILES = Object.freeze(['memory.md', 'pending.md', 'archive.md', 'state.json'])

/** `<DSH_HOME>/engram`。 */
export function engramDir(dshHome) {
  return path.join(dshHome, ENGRAM_DIR)
}

/** 摘要用的短时间戳（文件名后缀）：与 restore.js 里 sidecar 的后缀同一套写法。 */
function stamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-')
}

/**
 * 把一个 `engram/...` 的备份条目认成清单里的文件。
 *
 * 结构不对或名字不认识一律**抛错**（与 webview/ 那条同款）：备份树是外部输入，
 * 多一层目录、多一个文件说明它不是我们采出来的，猜一个解释再写盘是最糟的选择。
 * @param {{ rel: string, parts: string[] }} entry
 * @returns {string} `memory.md` / `pending.md` / `archive.md` / `state.json`
 */
export function engramEntryName(entry) {
  const parts = entry?.parts ?? []
  if (parts.length !== 2) {
    throw new Error(`恢复被拒绝：engram/ 下只放 ${ENGRAM_FILES.join(' / ')}，但出现了 ${entry?.rel}`)
  }
  const name = parts[1]
  if (!ENGRAM_FILES.includes(name)) {
    throw new Error(`恢复被拒绝：不认识 engram 里的文件 ${entry.rel}（只认 ${ENGRAM_FILES.join(' / ')}）`)
  }
  return name
}

/** 校验写入目标没越出 DSH_HOME（与 restore.js 里的 insideHome 是同一套判据）。 */
function insideHome(dshHome, target, from) {
  const resolved = path.resolve(target)
  if (!isInside(dshHome, resolved)) {
    throw new Error(`恢复被拒绝：备份树里的路径越出了 DSH_HOME（${from} → ${resolved}）`)
  }
  return resolved
}

/**
 * 计划阶段（**只读**，一个字节都不写）：算出这些记忆文件要写到哪。
 *
 * **本机已有同名文件就不覆盖**——与凭据文件、会话同一条"只增不改"的规矩：
 * 目标改成 `.restored-<时间戳>` 的 sidecar 并标记 `sidecar: true`，让这件事在计划里就看得见。
 * @param {string} dshHome
 * @param {Array<{rel:string, parts:string[], buffer:Buffer}>} entries 备份树里 `engram/` 的那些条目
 * @param {string} suffix 时间戳后缀（与这次计划里其它 sidecar 共用一个，便于事后对账）
 * @returns {Promise<Array<{from:string, name:string, to:string, sidecar:boolean, content:Buffer}>>}
 */
export async function planEngramFiles(dshHome, entries, suffix) {
  const items = []
  for (const entry of entries ?? []) {
    const name = engramEntryName(entry)
    const base = insideHome(dshHome, path.join(engramDir(dshHome), name), entry.rel)
    const sidecar = await fileExists(base)
    items.push({
      from: entry.rel,
      name,
      to: sidecar ? `${base}.restored-${suffix}` : base,
      sidecar,
      content: entry.buffer,
    })
  }
  return items
}

/**
 * 应用阶段：把这批文件写回本机。
 *
 * `writeOne` 由 restore.js 提供（它负责再校验一次路径并记账），这里只补一件事：
 * **计划生成之后本机才出现的同名文件**也按"不覆盖"处理（与凭据文件同款）。
 * @param {object[]} items {@link planEngramFiles} 的返回值
 * @param {{ dshHome: string, dryRun: boolean, writeOne: (item: object) => Promise<void> }} options
 * @returns {Promise<string[]>} 给人看的说明（"本机已有，另存为 …"），restore.js 拼进执行结果
 */
export async function applyEngramFiles(items, { dshHome, dryRun, writeOne }) {
  const notes = []
  for (const item of items ?? []) {
    const base = path.resolve(engramDir(dshHome), item.name)
    const to = path.resolve(item.to) === base && (await fileExists(base)) ? `${base}.restored-${stamp()}` : path.resolve(item.to)
    await writeOne({ from: item.from, to, content: item.content })
    if (to !== base) notes.push(`本机已有 engram/${item.name}，未覆盖，${dryRun ? '将另存为' : '已另存为'} ${to}`)
  }
  return notes
}
