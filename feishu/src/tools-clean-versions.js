/**
 * `feishu_clean_versions` — 清理"· 旧版 YYYY-MM-DD HH:mm"这类版本快照。
 *
 * 为什么需要：推送/覆盖前会给云端旧正文留快照，但早期实现漏了目录 token，快照全落到根目录，
 * 以及"误判本地改动"时反复生成 —— 于是根目录堆了一片「… · 旧版 2026-11-19 14:45」。
 * 这个工具按"每个原标题只留最新 N 份"来清，默认只报告。
 */
import { fail, toolsRegister } from './register.js'
import { markIndexDirty } from './index-store.js'
import { VERSION_MARK, parseVersionName } from './versions.js'

/** 遍历目录树，收集所有版本快照文档（有界）。 */
async function collectSnapshots({ api, rootToken = '', maxFolders = 300, maxDepth = 8 }) {
  const out = []
  const seen = new Set()
  const queue = [{ token: String(rootToken || ''), depth: 0 }]
  while (queue.length) {
    const node = queue.shift()
    const key = node.token || '(root)'
    if (seen.has(key) || seen.size >= maxFolders) continue
    seen.add(key)
    let files = []
    try {
      const listing = await api.listFiles({ folderToken: node.token || undefined, pageSize: 200 })
      files = Array.isArray(listing?.files) ? listing.files : []
    } catch {
      continue
    }
    for (const file of files) {
      const token = String(file?.token ?? '')
      const name = String(file?.name ?? '')
      const type = String(file?.type ?? '')
      if (!token) continue
      if (type === 'folder') {
        if (node.depth < maxDepth) queue.push({ token, depth: node.depth + 1 })
        continue
      }
      if (!name.includes(VERSION_MARK)) continue
      const parsed = parseVersionName({ name: name, token: token, type: type })
      out.push({ token, name, folderToken: node.token || '', base: parsed?.base ?? name, at: parsed?.at ?? 0 })
    }
  }
  return out
}

export function registerCleanVersions(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_clean_versions',
    description: '清理「· 旧版 …」版本快照：每个原标题只保留最新 N 份（默认 0 = 全删）。默认只报告。**写操作**：apply + confirm 才执行。',
    properties: {
      keep: { type: 'number', description: '每个原标题保留几份（默认 0 = 全删）' },
      withinHours: { type: 'number', description: '只处理最近 N 小时生成的快照（0 = 不限）' },
      apply: { type: 'boolean', description: 'true 才真的删（进回收站）' },
      confirm: { type: 'boolean', description: '与 apply 同时为 true 才执行' },
      limit: { type: 'number', description: '本次最多删几份（默认 200）' },
    },
    schema: {
      type: 'object',
      properties: {
        found: { type: 'number' },
        deleted: { type: 'number' },
        kept: { type: 'number' },
        dryRun: { type: 'boolean' },
        failed: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, error: { type: 'string' } } } },
        ok: { type: 'boolean' },
      },
      required: ['found', 'deleted'],
    },
    render(args, value) {
      return [{ type: 'text', text: value?.dryRun
        ? `找到 ${value?.found ?? 0} 份版本快照；将删除 ${(value?.found ?? 0) - (value?.kept ?? 0)} 份（只报告）`
        : `版本快照：共 ${value?.found ?? 0} 份，删了 ${value?.deleted ?? 0} 份${value?.failed?.length ? ` · 失败 ${value.failed.length}` : ''}` }]
    },
    isConcurrencySafe: () => false,
    async executeImpl(args, runtime) {
      if (!runtime.api) throw fail({ code: 'api-missing', message: '宿主没有 api' }, '清理快照')
      const keep = Math.max(0, Number(args?.keep) || 0)
      const limit = Math.max(1, Math.min(400, Number(args?.limit) || 200))
      const apply = args?.apply === true && args?.confirm === true
      const withinHours = Math.max(0, Number(args?.withinHours) || 0)
      const cutoff = withinHours > 0 ? Date.now() - withinHours * 3600_000 : 0
      const all = await collectSnapshots({ api: runtime.api })
      const found = cutoff ? all.filter((item) => Number(item.at) >= cutoff) : all

      // 按原标题分组，每组保留最新 keep 份
      const groups = new Map()
      for (const item of found) {
        if (!groups.has(item.base)) groups.set(item.base, [])
        groups.get(item.base).push(item)
      }
      const victims = []
      let kept = 0
      for (const list of groups.values()) {
        list.sort((left, right) => right.at - left.at)
        kept += Math.min(keep, list.length)
        victims.push(...list.slice(keep))
      }

      if (!apply) return { found: found.length, deleted: 0, kept, dryRun: true, ok: true }

      let deleted = 0
      const failed = []
      for (const item of victims.slice(0, limit)) {
        try {
          await runtime.api.deleteDoc({ id: item.token, docType: 'docx' })
          deleted += 1
        } catch (error) {
          failed.push({ name: item.name, error: String(error?.message ?? error) })
        }
      }
      await markIndexDirty(runtime.dshHome).catch(() => {})
      return { found: found.length, deleted, kept, dryRun: false, failed, ok: failed.length === 0 }
    },
    action: '清理快照',
  }, deps)
}
