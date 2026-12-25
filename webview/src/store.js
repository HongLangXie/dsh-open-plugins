/**
 * `<DSH_HOME>/webview/library.json` 的**唯一**读 / 写入口（0.6.0 从 `library.js` 提出来）。
 *
 * 为什么单独一个文件：0.6.0 起这份账本多了 `sites` 段（`sites-store.js` 管人工增删与排序），
 * 而 `history` / `favorites` 仍归 `library.js`——两处改的是**同一份文件**，各自持一份
 * "读 → 改 → 写"就必然出现"后写的把先写的整段抹掉"。所以文件 IO 只留这一个门，
 * 两个模块都从这里拿同一份数据、用同一个队列写回去。
 *
 * 三条硬约定（原文从 `library.js` 搬过来，讲的就是这一段）：
 *   1. 文件不存在 → 空库；**坏 JSON / 结构不对 → 先备份成 `library.json.bak` 再当空库**，
 *      绝不抛错，也绝不把原文件的第一现场弄丢；
 *   2. 写盘一律**原子**（同目录临时文件 + rename）：半截文件会让下一次启动直接进"坏 JSON"分支；
 *   3. 各段的上限由各自的模块管（历史 500 / 收藏 200），这里只负责"把对象整份写回去"。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { resolveDshHome } from './home.js'

/** 本插件在 `$DSH_HOME` 下的工作目录（与 `webvault` 那个目录无关：这是本插件自己的账本）。 */
export const LIBRARY_DIR = 'webview'

/** 账本里认识的四个键：写盘时只带这些（其余键不动，免得把别人手写的字段抹掉）。 */
const STORE_KEYS = ['sites', 'sitesVersion', 'history', 'favorites']

/** `<DSH_HOME>/webview/library.json` */
export function libraryFile(dshHome = resolveDshHome()) {
  return path.join(dshHome, LIBRARY_DIR, 'library.json')
}

/** 坏文件先留个底；备份本身失败**不**影响"当作空库"这条路。 */
async function backupBroken(file, reason) {
  const target = `${file}.bak`
  try {
    await writeFile(target, `${JSON.stringify({ reason, at: new Date().toISOString() })}\n`, 'utf8')
    return target
  } catch {
    return ''
  }
}

/**
 * 读账本**原始对象**（不解释任何一段的语义）。
 *
 * **永远不抛**：读不出来给空对象 + 一句原因。各段自己按需规范化
 * （`library.js` 认 history / favorites，`sites-store.js` 认 sites / sitesVersion）。
 *
 * @param {string} [dshHome]
 * @returns {Promise<{data: object, file: string, reason: string}>}
 */
export async function readStore(dshHome = resolveDshHome()) {
  const file = libraryFile(dshHome)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { data: {}, file, reason: '' }
    return { data: {}, file, reason: `读不出来（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    // 原文件**不删不改**，另存一份 `.bak`；下一次写盘会覆盖正文件，那时第一现场还在备份里
    const backup = await backupBroken(file, `不是合法 JSON：${error?.message ?? error}`)
    return {
      data: {},
      file,
      reason: `不是合法 JSON${backup ? `（已备份为 ${backup}）` : '（备份失败）'}：${error?.message ?? error}`,
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const backup = await backupBroken(file, '顶层不是对象')
    return {
      data: {},
      file,
      reason: `顶层不是对象${backup ? `（已备份为 ${backup}）` : '（备份失败）'}（期望 { sites: [], history: [], favorites: [] }）`,
    }
  }

  return { data: parsed, file, reason: '' }
}

/** 原子写：临时文件 + rename（同目录，跨文件系统不会退化成"先删后写"）。 */
export async function writeStore(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  const payload = { version: 1 }
  for (const key of STORE_KEYS) {
    // `undefined` 表示"这一段这次不写"：`sites` 的**键不存在**正是"还没播种过"的判据
    if (data?.[key] !== undefined) payload[key] = data[key]
  }
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

/**
 * 「读 → 改 → 写」串行化：两个工具同时改同一份文件时，后写的会把先写的吞掉。
 * 排队不是性能问题（一次几毫秒），丢失更新才是。
 *
 * **不要嵌套**：已经在 `serialized` 里的任务别再调它（会自己等自己）。
 */
let writes = Promise.resolve()
export function serialized(task) {
  const next = writes.then(task, task)
  writes = next.then(function () {}, function () {})
  return next
}
