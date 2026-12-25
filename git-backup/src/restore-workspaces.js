/**
 * 工作区这一半的内聚逻辑：谁跟谁是同一个工作区、`sessionIds` 怎么并、`workspace.json` 下一版长什么样。
 *
 * 单独一个文件是因为这套规则和"写文件"无关，全是纯计算：
 * 输入本机注册表 + 备份注册表 + 这次导入的会话，输出一份"工作区改动清单"和一份新注册表。
 * 好处是它可以被单独读、单独测，而 restore.js 只负责路径校验与落盘。
 *
 * 三种工作区模式的差别只有一条线：
 * - `rebuild`：**整张注册表照备份重建**——备份里每个工作区都按原 `path` 注册（哪怕它一个会话都没有），
 *   同时把本机同 `path` 的条目并进去。
 * - `merge`：**只重建有内容的**——本机已有同 `path` 就并入 `sessionIds`；本机没有、
 *   而备份树里也没有属于它的会话时**不凭空造一个空工作区**（宁可少建，也别在用户工作区列表里塞空壳）。
 * - `repath`：**所有会话归到 `targetPath` 这一个工作区**，备份里其它工作区一个都不重建。
 *
 * 零依赖：只用 node: 内置的 randomUUID（剩下全是纯计算）。
 */
import { randomUUID } from 'node:crypto'

/** 保序去重合并若干 id 列表。 */
export function union(...lists) {
  const out = []
  const seen = new Set()
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const value of list) {
      if (typeof value !== 'string' || value === '' || seen.has(value)) continue
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

/** 工作区标题的兜底值：取路径最后一段。 */
export function deriveTitle(workspacePath) {
  const trimmed = String(workspacePath).replace(/[\\/]+$/, '')
  const segments = trimmed.split(/[\\/]/)
  return segments[segments.length - 1] || trimmed
}

/** 空注册表的模板；本机没有 workspace.json 时从它起步。 */
export function freshRegistry() {
  return {
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: {} },
  }
}

/**
 * 算出"工作区该怎么变"。
 *
 * 有一条与模式无关的过滤：备份注册表里的 `sessionIds` 只保留**恢复之后本机真会有**的 id
 * （这次导入的 + 本机已有的）。照抄一个本机并不存在的 id 会在工作区里留下"打不开的会话"，
 * 那比少写一个 id 难查得多。
 *
 * @param {object} input
 *   mode             'rebuild' | 'repath' | 'merge'
 *   targetPath       仅 repath 用：唯一的目标工作区路径
 *   local            本机现有注册表（可能 undefined）
 *   backup           备份里的注册表副本（可能 undefined）
 *   importedByCwd    Map<最终 cwd, 会话 id[]>：这次真的导进来的会话
 *   knownSessionIds  恢复之后本机真会有的全部会话 id
 * @returns {Array<object>} 每个元素描述一个工作区的 create / merge
 */
export function planWorkspaces({ mode, targetPath, local, backup, importedByCwd, knownSessionIds }) {
  const localWorkspaces = local?.tables?.workspaces ?? {}
  const backupWorkspaces = backup?.tables?.workspaces ?? {}
  const localIdByPath = new Map()
  for (const [id, entry] of Object.entries(localWorkspaces)) {
    if (entry && typeof entry.path === 'string') localIdByPath.set(entry.path, id)
  }
  const localIds = new Set(Object.keys(localWorkspaces))
  const realIds = (ids) => (Array.isArray(ids) ? ids : []).filter((id) => knownSessionIds.has(id))

  /** @type {Map<string, {path:string, imported:string[], backupEntry?:object, backupId?:string, origin:string}>} */
  const desired = new Map()
  const ensure = (workspacePath, origin) => {
    if (!desired.has(workspacePath)) {
      desired.set(workspacePath, { path: workspacePath, imported: [], origin })
    }
    const item = desired.get(workspacePath)
    if (origin === 'registry' || item.origin === 'session-cwd') item.origin = origin
    return item
  }

  if (mode === 'repath') {
    // 只有一个工作区；备份注册表里其它工作区（以及它们的 path）都不再出现。
    ensure(targetPath, 'target')
  } else {
    const hasTreeSessions = (workspacePath) => (importedByCwd.get(workspacePath) ?? []).length > 0
    for (const [id, entry] of Object.entries(backupWorkspaces)) {
      if (!entry || typeof entry.path !== 'string' || entry.path === '') continue
      if (mode === 'merge' && !hasTreeSessions(entry.path) && !localIdByPath.has(entry.path)) continue
      const item = ensure(entry.path, 'registry')
      item.backupEntry = entry
      item.backupId = id
    }
  }
  // 导入的会话一律按**最终 cwd** 归属：repath 下它们全都指向 targetPath，于是自然只对应一个工作区。
  for (const [workspacePath, ids] of importedByCwd) {
    const item = ensure(workspacePath, localIdByPath.has(workspacePath) ? 'local' : 'session-cwd')
    item.imported.push(...ids)
  }

  const now = new Date().toISOString()
  const plans = []
  for (const item of [...desired.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    const localId = localIdByPath.get(item.path)
    const fromBackup = realIds(item.backupEntry?.sessionIds)
    if (localId) {
      const existing = localWorkspaces[localId] ?? {}
      // 并集：本机原有的 + 备份注册表里同 path 的 + 这次真的导进来的。顺序保序，方便人读。
      const sessionIds = union(existing.sessionIds, fromBackup, item.imported)
      const before = Array.isArray(existing.sessionIds) ? existing.sessionIds.length : 0
      plans.push({
        action: 'merge',
        changed: sessionIds.length !== before,
        id: localId,
        path: item.path,
        title: typeof existing.title === 'string' ? existing.title : deriveTitle(item.path),
        sessionIds,
        added: sessionIds.slice(before),
        origin: item.origin,
      })
      continue
    }
    // 本机没有这个 path：用备份里的 uuid（它本来就是这条工作区的身份），
    // 除非本机已经有一个**同 uuid 不同 path** 的工作区——那就换一个新 uuid，绝不覆盖别人的身份。
    const id = item.backupId && !localIds.has(item.backupId) ? item.backupId : randomUUID()
    plans.push({
      action: 'create',
      changed: true,
      id,
      path: item.path,
      title: typeof item.backupEntry?.title === 'string' && item.backupEntry.title ? item.backupEntry.title : deriveTitle(item.path),
      sessionIds: union(fromBackup, item.imported),
      added: union(fromBackup, item.imported),
      createdAt: typeof item.backupEntry?.createdAt === 'string' && item.backupEntry.createdAt ? item.backupEntry.createdAt : now,
      updatedAt: now,
      origin: item.origin,
    })
  }
  return plans
}

/**
 * 把工作区改动合成"下一版 workspace.json"。
 *
 * 关键取舍：`global.workspaceIds` **不用**备份里的原值直接并集，而是"本机原有 ∪ 最终表里真实存在的 id"。
 * 理由：repath 模式故意不重建备份里那些工作区，若把它们的 uuid 照抄进 global，DSH 会列出打不开的空工作区。
 * `archivedSessionIds` / `pinnedSessionIds` 与工作区无关，照文档要求直接取并集。
 * 另外：`unit` 与 `tables` 的其它字段一个字节都不动（只替换 `tables.workspaces`）。
 *
 * @param {object|undefined} local 本机现有注册表
 * @param {object|undefined} backup 备份里的注册表副本
 * @param {Array<object>} workspacePlans {@link planWorkspaces} 的结果
 * @returns {object} 下一版注册表（纯数据，可直接写盘）
 */
export function buildNextRegistry(local, backup, workspacePlans) {
  const base = local ? structuredClone(local) : freshRegistry()
  if (!local && backup?.unit && typeof backup.unit === 'object') base.unit = structuredClone(backup.unit)
  const tables = { ...(base.tables ?? {}) }
  const workspaces = { ...(tables.workspaces ?? {}) }
  for (const item of workspacePlans) {
    if (item.action === 'create') {
      workspaces[item.id] = {
        path: item.path,
        title: item.title,
        sessionIds: [...item.sessionIds],
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      }
    } else if (item.changed) {
      workspaces[item.id] = { ...workspaces[item.id], sessionIds: [...item.sessionIds], updatedAt: new Date().toISOString() }
    }
  }
  tables.workspaces = workspaces
  base.tables = tables
  base.global = {
    ...(base.global ?? {}),
    initialized: base.global?.initialized ?? true,
    workspaceIds: union(base.global?.workspaceIds, Object.keys(workspaces)),
    archivedSessionIds: union(base.global?.archivedSessionIds, backup?.global?.archivedSessionIds),
    pinnedSessionIds: union(base.global?.pinnedSessionIds, backup?.global?.pinnedSessionIds),
  }
  return base
}
