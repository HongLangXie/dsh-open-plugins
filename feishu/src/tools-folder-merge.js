/**
 * `feishu_folder_merge` — 把 `from` 文件夹合并进 `into`（递归）。
 *
 * 为什么需要：多次尝试会留下两棵同名子树（例如两个「学习」），内容分散在两边，
 * 飞书 UI 里要一级级拖。这个工具按名字对齐递归合并：同名子目录继续往下合，
 * 只在一边存在的子目录整体移动过去，最后删掉空的 `from`。
 */
import { fail, toolsRegister } from './register.js'
import { markIndexDirty } from './index-store.js'

async function listOf(api, token) {
  try {
    const listing = await api.listFiles({ folderToken: token, pageSize: 200 })
    return Array.isArray(listing?.files) ? listing.files : []
  } catch {
    return []
  }
}

/**
 * @returns {Promise<{ moves: number, mergedDeeper: number, deleted: boolean, log: string[] }>}
 */
export async function mergeFolders({ api, from, into, dryRun = false, limit = 200, depth = 0 }) {
  const log = []
  let moves = 0
  let mergedDeeper = 0
  const fromFiles = await listOf(api, from)
  const intoFiles = await listOf(api, into)
  const intoByName = new Map(intoFiles.map((file) => [String(file.name ?? '').trim(), file]))

  for (const file of fromFiles) {
    if (moves + mergedDeeper >= limit) break
    const name = String(file.name ?? '').trim()
    const isFolder = String(file.type ?? '') === 'folder'
    const twin = intoByName.get(name)
    if (isFolder && twin && String(twin.type) === 'folder') {
      // 同名子目录：递归合并
      const deeper = await mergeFolders({ api, from: file.token, into: twin.token, dryRun, limit: limit - moves - mergedDeeper, depth: depth + 1 })
      moves += deeper.moves
      mergedDeeper += 1
      log.push(`${'  '.repeat(depth)}↳ 合并同名子目录 ${name}（${deeper.moves} 次移动）`)
      continue
    }
    if (dryRun) { log.push(`${'  '.repeat(depth)}→ 将移动 ${isFolder ? '目录' : '文档'} ${name}`); moves += 1; continue }
    try {
      await api.moveFile({ token: file.token, folderToken: into, docType: isFolder ? 'folder' : String(file.type ?? 'docx') })
      moves += 1
      log.push(`${'  '.repeat(depth)}→ 移动 ${name}`)
    } catch (error) {
      log.push(`${'  '.repeat(depth)}✗ 移动失败 ${name}: ${String(error?.message ?? error)}`)
    }
  }

  let deleted = false
  if (!dryRun && depth === 0) {
    const left = await listOf(api, from)
    if (left.length === 0) {
      try { await api.deleteDoc({ id: from, docType: 'folder' }); deleted = true } catch { deleted = false }
    }
  }
  return { moves, mergedDeeper, deleted, log }
}

export function registerFolderMerge(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_folder_merge',
    description: '把一个文件夹**合并进**另一个（递归）：同名子目录继续往下合，只在一侧存在的子项整体移动，最后删掉空的源目录。'
      + '用于收拾"两棵同名子树"。默认 dryRun 只报告。**写操作**：apply + confirm 才执行。',
    properties: {
      from: { type: 'string', description: '要并掉的文件夹 token' },
      into: { type: 'string', description: '保留的文件夹 token' },
      apply: { type: 'boolean', description: 'true 才真的移动/删除；默认只报告' },
      confirm: { type: 'boolean', description: '与 apply 同时为 true 才执行' },
    },
    required: ['from', 'into'],
    schema: {
      type: 'object',
      properties: {
        moves: { type: 'number' },
        mergedDeeper: { type: 'number' },
        deleted: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        log: { type: 'array', items: { type: 'string' } },
        ok: { type: 'boolean' },
      },
      required: ['moves', 'deleted'],
    },
    render(args, value) {
      const head = value?.dryRun
        ? `将移动 ${value?.moves ?? 0} 项（只报告）`
        : `已移动 ${value?.moves ?? 0} 项${value?.deleted ? ' · 源目录已删除' : ' · 源目录仍非空'}`
      return [{ type: 'text', text: [head, ...(value?.log ?? []).slice(0, 20)].join('\n') }]
    },
    isConcurrencySafe: () => false,
    async executeImpl(args, runtime) {
      if (!runtime.api) throw fail({ code: 'api-missing', message: '宿主没有 api' }, '合并目录')
      const from = typeof args?.from === 'string' ? args.from.trim() : ''
      const into = typeof args?.into === 'string' ? args.into.trim() : ''
      if (!from || !into) throw fail({ code: 'id-required', message: '需要 from 与 into' }, '合并目录')
      if (from === into) throw fail({ code: 'same-id', message: 'from 与 into 不能相同' }, '合并目录')
      const apply = args?.apply === true && args?.confirm === true
      const result = await mergeFolders({ api: runtime.api, from, into, dryRun: !apply })
      if (apply) await markIndexDirty(runtime.dshHome).catch(() => {})
      return { ...result, dryRun: !apply, ok: true }
    },
    action: '合并目录',
  }, deps)
}
