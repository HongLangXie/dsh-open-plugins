/**
 * webview 插件的运行数据：备份时收进 `webview/`，恢复时写回 `<DSH_HOME>/webview/`。
 *
 * 为什么单独一个文件：`restore.js` 正好顶在 600 行上限（README.md 1.3），这段逻辑放进去必然超标；
 * 而它只依赖 paths.js，独立出来反而更好测（计划 = 只读，应用 = 只按计划写）。
 *
 * 两份文件的来历（是 webview 插件自己的账本，不是 DSH 宿主的东西）：
 *  - `sessions.json`：各站会话快照（cookie + localStorage）。**明文**——打开开关就等于让它进 git 历史。
 *  - `library.json`：站点列表（含 order 与账号）、访问历史、收藏。
 *  - `cookies.json`（2026-11-19 起）：通过 DSH 自己的调试口导出的**全部** cookie，**含 httpOnly**。
 *    它才是"换机后仍保持登录态"的那份；同样是明文，风险与上面两份一致（都是私有库才允许推）。
 *
 * `includeWebview` 与 `includeCredentials` 是**两个独立开关**：这把只管这两份文件，那把只管 `.credentials.yaml`。
 */
import path from 'node:path'

import { fileExists, isInside } from './paths.js'

/** 备份树里的目录名（与 `<DSH_HOME>/webview/` 同名，一眼对得上）。 */
export const WEBVIEW_DIR = 'webview'

/** 要带的两份文件；顺序固定（README 文案、统计与测试都按它来）。 */
export const WEBVIEW_FILES = Object.freeze(['sessions.json', 'library.json', 'cookies.json'])

/** `<DSH_HOME>/webview`。 */
export function webviewDir(dshHome) {
  return path.join(dshHome, WEBVIEW_DIR)
}

/** 摘要用的短时间戳（文件名后缀）：与 restore.js 里 sidecar 的后缀同一套写法。 */
function stamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-')
}

/**
 * 把一个 `webview/...` 的备份条目认成清单里的文件。
 *
 * 结构不对或名字不认识一律**抛错**（与 `settings.yaml` 那条同款）：备份树是外部输入，
 * 多一层目录、多一个文件说明它不是我们采出来的，猜一个解释再写盘是最糟的选择。
 * @param {{ rel: string, parts: string[] }} entry
 * @returns {string} `sessions.json` / `library.json`
 */
export function webviewEntryName(entry) {
  const parts = entry?.parts ?? []
  if (parts.length !== 2) {
    throw new Error(`恢复被拒绝：webview/ 下只放 ${WEBVIEW_FILES.join(' / ')}，但出现了 ${entry?.rel}`)
  }
  const name = parts[1]
  if (!WEBVIEW_FILES.includes(name)) {
    throw new Error(`恢复被拒绝：不认识 webview 里的文件 ${entry.rel}（只认 ${WEBVIEW_FILES.join(' / ')}）`)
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
 * 计划阶段（**只读**，一个字节都不写）：算出这两份文件要写到哪。
 *
 * **本机已有同名文件就不覆盖**——与凭据文件、会话同一条"只增不改"的规矩：
 * 目标改成 `.restored-<时间戳>` 的 sidecar 并标记 `sidecar: true`，让这件事在计划里就看得见。
 * @param {string} dshHome
 * @param {Array<{rel:string, parts:string[], buffer:Buffer}>} entries 备份树里 `webview/` 的那些条目
 * @param {string} suffix 时间戳后缀（与这次计划里其它 sidecar 共用一个，便于事后对账）
 * @returns {Promise<Array<{from:string, name:string, to:string, sidecar:boolean, content:Buffer}>>}
 */
export async function planWebviewFiles(dshHome, entries, suffix) {
  const items = []
  for (const entry of entries ?? []) {
    const name = webviewEntryName(entry)
    const base = insideHome(dshHome, path.join(webviewDir(dshHome), name), entry.rel)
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
 * @param {object[]} items {@link planWebviewFiles} 的返回值
 * @param {{ dshHome: string, dryRun: boolean, writeOne: (item: object) => Promise<void> }} options
 * @returns {Promise<string[]>} 给人看的说明（"本机已有，另存为 …"），restore.js 拼进执行结果
 */
export async function applyWebviewFiles(items, { dshHome, dryRun, writeOne }) {
  const notes = []
  for (const item of items ?? []) {
    const base = path.resolve(webviewDir(dshHome), item.name)
    const to = path.resolve(item.to) === base && (await fileExists(base)) ? `${base}.restored-${stamp()}` : path.resolve(item.to)
    await writeOne({ from: item.from, to, content: item.content })
    if (to !== base) notes.push(`本机已有 webview/${item.name}，未覆盖，${dryRun ? '将另存为' : '已另存为'} ${to}`)
  }
  return notes
}
