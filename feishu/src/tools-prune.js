/**
 * `feishu_prune_empty` — delete folders that have no children at all.
 *
 * Born from a real accident: a network failure during a migration made the folder walk restart and
 * create a second copy of 54 categories. This tool finds folders with nothing inside (no notes, no
 * sub-folders) and moves them to the recycle bin, bounded per call and dry-run by default.
 */
import { fail, toolsRegister } from './register.js'
import { markIndexDirty } from './index-store.js'
import { readSettings } from './settings.js'

async function listFolder(api, token) {
  try {
    const listing = await api.listFiles({ folderToken: token || undefined, pageSize: 200 })
    return Array.isArray(listing?.files) ? listing.files : []
  } catch {
    return null
  }
}

export function registerPruneEmpty(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_prune_empty',
    description: '找出**没有任何子项**的文件夹（同名重建留下的空壳），按需删进回收站。默认只报告（dryRun），要真删给 apply: true + confirm: true。'
      + '有界：一次最多删 limit 个（默认 60）。',
    properties: {
      rootToken: { type: 'string', description: '从哪个文件夹开始扫（默认设置的 targetFolderToken，空=根）' },
      limit: { type: 'number', description: '最多删几个（默认 60）' },
      apply: { type: 'boolean', description: 'true = 真的删；默认只报告' },
      confirm: { type: 'boolean', description: '与 apply 同时为 true 才执行' },
    },
    required: [],
    schema: {
      type: 'object',
      properties: {
        scanned: { type: 'number' },
        empty: { type: 'number' },
        deleted: { type: 'number' },
        dryRun: { type: 'boolean' },
        samples: { type: 'array', items: { type: 'string' } },
      },
      required: ['scanned', 'empty', 'deleted'],
    },
    render(args, value) {
      const head = value?.dryRun
        ? `扫了 ${value?.scanned ?? 0} 个文件夹，空壳 ${value?.empty ?? 0} 个（**只报告，未删**）`
        : `扫了 ${value?.scanned ?? 0} 个文件夹，空壳 ${value?.empty ?? 0} 个，已删 ${value?.deleted ?? 0} 个`
      const sample = (value?.samples ?? []).slice(0, 10).map((item) => '- ' + item).join('\n')
      return [{ type: 'text', text: sample ? head + '\n' + sample : head }]
    },
    async executeImpl(args, runtime) {
      if (!runtime.api) throw fail({ code: 'api-missing', message: '宿主没有 api' }, '清理空文件夹')
      const settings = await readSettings(runtime.dshHome)
      const root = typeof args?.rootToken === 'string' && args.rootToken ? args.rootToken : String(settings.targetFolderToken || '')
      const limit = Math.max(1, Math.min(300, Number(args?.limit) || 60))
      const apply = args?.apply === true && args?.confirm === true

      const queue = [{ token: root, path: '' }]
      const seen = new Set()
      const nodes = []            // { token, path, notes: 直接笔记数, files: 子目录 token[] }
      const notesOf = new Map()
      while (queue.length && seen.size < 500) {
        const node = queue.shift()
        const key = node.token || '(root)'
        if (seen.has(key)) continue
        seen.add(key)
        const files = await listFolder(runtime.api, node.token)
        if (!files) continue
        const childTokens = []
        let direct = 0
        for (const file of files) {
          if (String(file?.type) === 'folder') childTokens.push(String(file.token))
          else direct += 1
        }
        notesOf.set(key, direct)
        nodes.push({ token: node.token, path: node.path || node.token, childTokens })
        for (const file of files) {
          if (String(file?.type) !== 'folder') continue
          queue.push({ token: String(file.token), path: node.path ? `${node.path} / ${file.name}` : String(file.name ?? '') })
        }
      }

      // 2) 自底向上算"子树里是否有笔记"
      const subtreeNotes = new Map()
      for (let index = nodes.length - 1; index >= 0; index -= 1) {
        const node = nodes[index]
        const key = node.token || '(root)'
        let total = notesOf.get(key) ?? 0
        for (const child of node.childTokens) total += subtreeNotes.get(child) ?? 0
        subtreeNotes.set(key, total)
      }

      const scanned = nodes.length
      const empty = nodes
        .filter((node) => node.token && (subtreeNotes.get(node.token) ?? 0) === 0)
        .map((node) => ({ token: node.token, path: node.path }))

      let deleted = 0
      if (apply) {
        for (const item of empty.slice(0, limit)) {
          try {
            await runtime.api.deleteDoc({ id: item.token, docType: 'folder' })
            deleted += 1
          } catch {
            // 已经被别处删掉就跳过
          }
        }
        await markIndexDirty(runtime.dshHome).catch(() => {})
      }

      return { scanned, empty: empty.length, deleted, dryRun: !apply, samples: empty.map((item) => item.path) }
    },
    action: '清理空文件夹',
  }, deps)
}
