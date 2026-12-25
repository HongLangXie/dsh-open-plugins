/**
 * 删除一个会话：**本插件唯一真正动手的地方**。
 *
 * ## 六处痕迹（照 `@was35/dsh-reclaim` 的 `lib/delete-session.js` 实测清单）
 *
 * | # | 位置 | 处理方式 |
 * | :--- | :--- | :--- |
 * | ① | `sessions/<工作区>/<会话id>/` | 搬进隔离区（可还原），不是直接删 |
 * | ② | `storages/session_projcache/sessions/<id>.json` | 一并搬进同一批 |
 * | ③ | 工作区的 `sessionIds` 记账 | 调官方 `Workspace.detachSession(id)`；**绝不**自己改 JSON |
 * | ④ | 持久索引 | 本机实测没有这种索引，报"空"而不是假设 |
 * | ⑤ | 后台任务归属 | **动手之前**查；还持有任务的会话不删 |
 * | + | `%TEMP%` 下 `dsh-spill-<rand>` 里的 `session-<hash>` 目录 | 本插件新增：连带的临时文件 |
 * | + | `<DSH_HOME>/shots/<会话id>/` | 本插件新增：`shot` 的截图原图，搬进隔离区 |
 *
 * ## 为什么顺序是「先移文件，再 detach」
 *
 * 工作区实体每次写都会剪掉"会话目录已不存在"的成员。所以先移文件，宿主的记账**自己就会收敛**，
 * `detachSession` 只是把这件事显式说一遍。反过来的话，一旦移文件失败，留下的状态是
 * "记账说没有、文件还在"——比两端任何一种都糟。
 *
 * ## 归档集合那个 id 不修
 *
 * 官方没有 unarchive 操作，所以"删掉一个已归档会话"之后，它的 id 会永远留在
 * `global.archivedSessionIds` 里（约 44 字节/id）。本插件**只报告**这个残留，不手改别人的存储。
 *
 * ## 隔离区而不是直接删
 *
 * 与 `residue` 同源：真正的删除是不可恢复的，而"搬进 `<DSH_HOME>/session-gc/trash/<批次>/"`
 * 可以逐字节还原。使用者确认无误后再「彻底清空」，那一步才是不可恢复的。
 */

import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { classifyLiveness } from './liveness.js'
import { normalizeSessionId } from './inventory.js'
import { measureDir, removeTempDirs } from './tempfiles.js'
import { projectionCacheDir, workDir, workspaceRegistryFile } from './home.js'

const text = (value) => String(value ?? '').trim()

function describeCause(cause) {
  const name = cause?.name ?? 'Error'
  const message = cause?.message ?? String(cause)
  return `${name}: ${message}`
}

/** 批次 id：按时间排、可读、不重复。 */
export function newBatchId(now = Date.now()) {
  const iso = new Date(now).toISOString().replace(/[:.]/g, '-').replace('Z', '')
  const suffix = Math.random().toString(36).slice(2, 6)
  return `${iso}-${suffix}`
}

/** 隔离区根目录。 */
export function trashRoot(dshHome) {
  return path.join(workDir(dshHome), 'trash')
}

/** 一批隔离区目录。 */
export function batchDir(dshHome, batchId) {
  return path.join(trashRoot(dshHome), batchId)
}

/**
 * 读工作区注册表，找出"哪个工作区记账了这个会话"。
 *
 * 只读。找不到返回空数组（不是错误：很多会话本来就不在任何工作区的 `sessionIds` 里，
 * 实测注册表 183 条 vs 磁盘 1797 个）。
 * @param {string} dshHome
 * @param {string} sessionId
 * @returns {Promise<{ok:boolean, workspaceIds:string[], reason:string|null}>}
 */
export async function findAccountingWorkspaces(dshHome, sessionId) {
  const file = workspaceRegistryFile(dshHome)
  let parsed
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'))
  } catch (cause) {
    return { ok: false, workspaceIds: [], reason: `读不到 ${file}：${describeCause(cause)}` }
  }
  const id = normalizeSessionId(sessionId)
  const tables = parsed?.tables?.workspaces ?? {}
  const workspaceIds = []
  for (const [workspaceId, record] of Object.entries(tables)) {
    const ids = Array.isArray(record?.sessionIds) ? record.sessionIds : []
    if (ids.some((entry) => normalizeSessionId(entry) === id)) workspaceIds.push(workspaceId)
  }
  return { ok: true, workspaceIds, reason: null }
}

/**
 * 后台任务归属：这个会话还持有活着的任务吗？
 *
 * 三种结果，判据刻意分成两层（这一点与判活**不同**）：
 *
 * - **服务根本不存在** → `clear`。该宿主没有后台任务机制，就不可能有会话持有任务；
 *   把它当作 `unknown` 会让"没装 job 能力的 profile"里一条会话都删不掉，插件等于失效。
 * - **服务存在、但读不出来**（`list()` 抛错、返回的不是数组） → `unknown`。
 *   这时候"有任务但读不到"是真实可能的，必须落向不删。
 *
 * @param {object} ctx
 * @param {string} sessionId
 * @returns {'clear'|'owned'|'unknown'}
 */
export function jobOwnership(ctx, sessionId) {
  let jobs
  try {
    jobs = ctx?.get?.('jobs') ?? null
  } catch {
    // 取服务这一步抛异常，说明服务在但是坏的：这不是"没有这个机制"，按未知处理。
    return 'unknown'
  }
  if (jobs === null || jobs === undefined) return 'clear'
  if (typeof jobs.list !== 'function') return 'unknown'
  let list
  try {
    list = jobs.list()
  } catch {
    return 'unknown'
  }
  if (!Array.isArray(list)) return 'unknown'
  const id = normalizeSessionId(sessionId)
  const owned = list.some((job) => normalizeSessionId(job?.sessionId) === id)
  return owned ? 'owned' : 'clear'
}

/**
 * 这一条会话现在能不能删。**动手那一刻调用**，不要用显示用的旧快照。
 *
 * @param {object} ctx
 * @param {object} session `inventory.listSessions()` 的一条
 * @param {object} [options]
 * @param {boolean} [options.requireArchived] 是否要求必须已归档（自动清理传 true；手动强制删传 false）
 * @returns {{deletable:boolean, blockers:string[], liveness:string, notes:string[]}}
 */
export function assessDeletable(ctx, session, options = {}) {
  const blockers = []
  const notes = []
  const liveness = classifyLiveness(ctx, session?.id)
  if (liveness !== 'not-live') blockers.push(`liveness-${liveness}`)

  if (options.requireArchived === true) {
    if (session?.archived === null || session?.archived === undefined) blockers.push('archived-unknown')
    else if (session.archived !== true) blockers.push('not-archived')
  }
  if (session?.pinned === true) blockers.push('pinned')

  const ownership = jobOwnership(ctx, session?.id)
  if (ownership === 'owned') blockers.push('owns-background-job')
  if (ownership === 'unknown') {
    blockers.push('job-ownership-unknown')
    notes.push('后台任务服务存在但读不出来，按"可能持有任务"处理')
  }

  return { deletable: blockers.length === 0, blockers, liveness, notes }
}

/**
 * 删一个会话：搬文件 → 搬投影缓存 → detach 记账 → 清临时文件。
 *
 * **调用方必须先用 {@link assessDeletable} 确认**；这里会再判一次活会话（防陈旧快照）。
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.dshHome
 * @param {object} options.session
 * @param {string} options.batchId
 * @param {boolean} [options.requireArchived]
 * @param {object[]} [options.tempEntries] `scanSpillDirs()` 的结果（用于连带清临时文件）
 * @param {boolean} [options.cleanTempFiles]
 * @returns {Promise<object>} 一条可写进证据的记录
 */
export async function deleteOneSession(ctx, options) {
  const { dshHome, batchId } = options
  const session = options.session ?? {}
  const id = normalizeSessionId(session.id)
  const record = {
    sessionId: id,
    title: session.title ?? null,
    archived: session.archived ?? null,
    bytes: Number(session.bytes) || 0,
    ok: false,
    moved: [],
    detached: null,
    temp: null,
    shots: null,
    blockers: [],
    error: null,
    leftoverArchivedId: false,
  }

  if (id === '') {
    record.error = '会话 id 为空'
    return record
  }

  // 动手前再判一次活：显示用的快照可能已经过期。
  const assessment = assessDeletable(ctx, { ...session, id }, { requireArchived: options.requireArchived === true })
  if (!assessment.deletable) {
    record.blockers = assessment.blockers
    record.error = '不满足删除条件'
    return record
  }

  const batch = batchDir(dshHome, batchId)
  const movedSessionDir = path.join(batch, 'sessions', session.workspace ?? '_', session.dirName ?? id)
  const projectionFile = path.join(projectionCacheDir(dshHome), `${session.dirName ?? id}.json`)
  const movedProjection = path.join(batch, 'projcache', `${session.dirName ?? id}.json`)

  try {
    // ① 会话目录
    await mkdir(path.dirname(movedSessionDir), { recursive: true })
    await cp(session.dirPath, movedSessionDir, { recursive: true, errorOnExist: false, force: true })
    const measured = await measureDir(movedSessionDir)
    if (measured.files === 0) throw new Error('复制完成后隔离区里没有文件，放弃删除原目录')
    await rm(session.dirPath, { recursive: true, force: true })
    record.moved.push({ kind: 'session', from: session.dirPath, to: movedSessionDir, bytes: measured.bytes })
    record.bytes = measured.bytes

    // ② 投影缓存（可能不存在，不存在不是错）
    let projectionMoved = false
    try {
      await stat(projectionFile)
      await mkdir(path.dirname(movedProjection), { recursive: true })
      await cp(projectionFile, movedProjection, { force: true })
      await rm(projectionFile, { force: true })
      projectionMoved = true
      record.moved.push({ kind: 'projection', from: projectionFile, to: movedProjection, bytes: 0 })
    } catch {
      // 没有投影缓存是正常的（新会话还没来得及写，或本来就没写过）。
    }
    record.projectionMoved = projectionMoved

    // ③ 记账：调官方 detachSession，绝不手改 JSON
    record.detached = await detachAccounting(ctx, id)

    // + 临时文件（本插件新增）
    if (options.cleanTempFiles === true && Array.isArray(options.tempEntries)) {
      const { tempDirsOfSession } = await import('./tempfiles.js')
      const targets = tempDirsOfSession(options.tempEntries, id)
      if (targets.length > 0) {
        const removed = await removeTempDirs(targets)
        record.temp = {
          removed: removed.removed.length,
          failed: removed.failed,
          bytes: removed.bytes,
        }
      } else {
        record.temp = { removed: 0, failed: [], bytes: 0 }
      }
    }

    // + 截图原图（本插件新增）：<DSH_HOME>/shots/<会话 id>/ → 隔离区
    record.shots = { removed: false, bytes: 0, error: null }
    const shotsDir = path.join(dshHome, 'shots', id)
    const movedShots = path.join(batch, 'shots', id)
    try {
      await stat(shotsDir)
      await mkdir(path.dirname(movedShots), { recursive: true })
      await cp(shotsDir, movedShots, { recursive: true, errorOnExist: false, force: true })
      const measuredShots = await measureDir(movedShots)
      if (measuredShots.files === 0) throw new Error('截图目录是空的，放弃删除原目录')
      await rm(shotsDir, { recursive: true, force: true })
      record.shots = { removed: true, bytes: measuredShots.bytes, from: shotsDir, to: movedShots, error: null }
    } catch (cause) {
      // 没有这个目录是正常的（这个会话没截过图）。
      if (cause?.code !== 'ENOENT') record.shots.error = describeCause(cause)
    }

    record.ok = true
    if (record.archived === true) record.leftoverArchivedId = true
    return record
  } catch (cause) {
    record.error = describeCause(cause)
    return record
  }
}

/**
/**
 * 调官方 `Workspace.detachSession`。
 *
 * **不手改 `workspace.json`**：那是宿主的存储，手改只会制造两种状态不一致。
 * 拿不到注册表服务时如实报 `unavailable`，由调用方在证据里写清。
 * @param {object} ctx
 * @param {string} sessionId
 * @returns {Promise<{ok:boolean, method:string, workspaceIds:string[], reason:string|null}>}
 */
async function detachAccounting(ctx, sessionId) {
  let registry
  try {
    registry = ctx?.get?.('workspaceRegistry') ?? null
  } catch (cause) {
    return { ok: false, method: 'none', workspaceIds: [], reason: `ctx.get("workspaceRegistry") 抛出 ${describeCause(cause)}` }
  }
  if (registry === null || registry === undefined) {
    return { ok: false, method: 'none', workspaceIds: [], reason: '工作区注册表服务不可用' }
  }
  if (typeof registry.list !== 'function') {
    return { ok: false, method: 'none', workspaceIds: [], reason: '工作区注册表没有 list()' }
  }

  let workspaces
  try {
    workspaces = await registry.list()
  } catch (cause) {
    return { ok: false, method: 'none', workspaceIds: [], reason: `registry.list() 抛出 ${describeCause(cause)}` }
  }
  const items = Array.isArray(workspaces) ? workspaces : (workspaces?.items ?? [])
  const id = normalizeSessionId(sessionId)
  const holders = items.filter((workspace) => {
    const ids = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []
    return ids.some((entry) => normalizeSessionId(entry) === id)
  })
  if (holders.length === 0) {
    return { ok: true, method: 'none-needed', workspaceIds: [], reason: null }
  }

  const detachedIds = []
  const failures = []
  for (const workspace of holders) {
    const workspaceId = workspace?.workspaceId ?? workspace?.id ?? null
    try {
      if (typeof workspace.detachSession !== 'function') {
        failures.push(String(workspaceId ?? '(未知工作区)') + '：没有 detachSession()')
        continue
      }
      await workspace.detachSession(id)
      detachedIds.push(workspaceId)
    } catch (cause) {
      failures.push(String(workspaceId ?? '(未知工作区)') + '：' + describeCause(cause))
    }
  }
  return {
    ok: failures.length === 0,
    method: 'detachSession',
    workspaceIds: detachedIds,
    reason: failures.length > 0 ? failures.join('；') : null,
  }
}

/**
 * 写一批的清单文件（隔离区的"这批是什么"）。
 * @param {string} dshHome
 * @param {string} batchId
 * @param {object} payload
 */
export async function writeBatchManifest(dshHome, batchId, payload) {
  const dir = batchDir(dshHome, batchId)
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, 'manifest.json')
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return file
}

/**
 * 把一批隔离区彻底销毁（**不可恢复**）。
 * @param {string} dshHome
 * @param {string} batchId
 * @returns {Promise<{ok:boolean, bytes:number, files:number, error:string|null}>}
 */
export async function purgeBatch(dshHome, batchId) {
  const id = text(batchId)
  // 批次 id 守卫：不许带路径分隔符，防止删到隔离区外面。
  if (id === '' || id.includes('/') || id.includes('\\') || id.includes('..')) {
    return { ok: false, bytes: 0, files: 0, error: '批次 id 不合法' }
  }
  const dir = batchDir(dshHome, id)
  const measured = await measureDir(dir)
  if (measured.files === 0) {
    return { ok: false, bytes: 0, files: 0, error: '这一批是空的或不存在' }
  }
  try {
    await rm(dir, { recursive: true, force: true })
    return { ok: true, bytes: measured.bytes, files: measured.files, error: null }
  } catch (cause) {
    return { ok: false, bytes: 0, files: 0, error: describeCause(cause) }
  }
}

/**
 * 列隔离区里已有的批次。
 * @param {string} dshHome
 * @returns {Promise<object[]>}
 */
export async function listBatches(dshHome) {
  const root = trashRoot(dshHome)
  let entries
  try {
    entries = await stat(root)
  } catch {
    return []
  }
  if (!entries.isDirectory()) return []
  const { readdir } = await import('node:fs/promises')
  const names = await readdir(root, { withFileTypes: true })
  const batches = []
  for (const entry of names) {
    if (!entry.isDirectory()) continue
    const dir = path.join(root, entry.name)
    const measured = await measureDir(dir)
    let manifest = null
    try {
      manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'))
    } catch {
      manifest = null
    }
    batches.push({
      id: entry.name,
      bytes: measured.bytes,
      files: measured.files,
      sessions: Array.isArray(manifest?.sessions) ? manifest.sessions.length : null,
      createdAt: manifest?.createdAt ?? null,
      note: manifest?.note ?? null,
    })
  }
  batches.sort((left, right) => String(right.id).localeCompare(String(left.id)))
  return batches
}
