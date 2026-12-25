/**
 * Index tools: `feishu_reindex` (rebuild) and `feishu_locate` (fast lookup in the local index).
 *
 * Why bother: the global search API is the slow, noisy way to find "that one note". The index is
 * a local file the agent keeps fresh, so locating a note costs one file read instead of a search
 * round-trip — and `feishu_locate` rebuilds it once when it is stale, so nobody has to remember to.
 */
import { fail, toolsRegister } from './register.js'
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_FOLDERS, DEFAULT_MAX_NOTES, buildIndex, needsRebuild } from './index-build.js'
import {
  indexDocPath, indexRulesPath, readIndex, renderIndexDoc, renderRulesDoc, writeIndex,
} from './index-store.js'
import { renderIndexHtml } from './index-html.js'
import { queryIndex } from './index-query.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { readSettings } from './settings.js'

/** The file a human opens: `<DSH_HOME>/feishu/index/index.html` (tree + clickable links + filter). */
export function indexHtmlPath(dshHome) {
  return path.join(path.dirname(indexDocPath(dshHome)), 'index.html')
}

/** Alias used in tool results, so the returned path always matches what was written. */
function indexPathOf(dshHome) {
  return indexDocPath(dshHome)
}

/** Rebuild + persist the index and its three companion documents. */
export async function refreshIndex(runtime, options = {}) {
  const settings = await readSettings(runtime.dshHome)
  const result = await buildIndex({
    api: runtime.api,
    rootToken: String(settings.targetFolderToken || ''),
    maxFolders: options.maxFolders ?? DEFAULT_MAX_FOLDERS,
    maxNotes: options.maxNotes ?? DEFAULT_MAX_NOTES,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
  })
  await writeIndex(runtime.dshHome, result)
  const dir = path.dirname(indexDocPath(runtime.dshHome))
  await mkdir(dir, { recursive: true })
  await writeFile(indexDocPath(runtime.dshHome), renderIndexDoc(result), 'utf8')
  // 规则正文的唯一来源是仓库里的 plugins/feishu/RULES.md；读不到才用内置文本。
  let rulesText = renderRulesDoc()
  try {
    const raw = (await readFile(new URL('../RULES.md', import.meta.url), 'utf8')).trim()
    if (raw) rulesText = raw + '\n\n---\n\n> 本文件由 feishu_reindex 从 plugins/feishu/RULES.md 复制；改规则请改那边。\n'
  } catch {
    // 只装了包、没有仓库文件时用内置版本
  }
  await writeFile(indexRulesPath(runtime.dshHome), rulesText, 'utf8')
  const htmlPath = indexHtmlPath(runtime.dshHome)
  await writeFile(htmlPath, renderIndexHtml({ ...result, bodies: options.bodies }), 'utf8')
  return { ...result, htmlPath }
}

export function registerReindex(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_reindex',
    description: '重建飞书笔记的**本地索引**（`<DSH_HOME>/feishu/index/feishu-index.json` + `INDEX.md` + `RULES.md`）。'
      + '索引用于快速定位笔记（`feishu_locate`），飞书仍是唯一真相——重建只读飞书、只写本机。'
      + `有界：默认最多 ${DEFAULT_MAX_FOLDERS} 个文件夹 / ${DEFAULT_MAX_NOTES} 篇 / 深度 ${DEFAULT_MAX_DEPTH}，超出会标 truncated。`,
    properties: {
      maxFolders: { type: 'number', description: '最多扫几个文件夹（默认 40，上限 200）' },
      maxNotes: { type: 'number', description: '最多记几篇笔记（默认 800，上限 5000）' },
      maxDepth: { type: 'number', description: '往下钻几层（默认 4，上限 10）' },
    },
    required: [],
    schema: {
      type: 'object',
      properties: {
        notebooks: { type: 'number' },
        notes: { type: 'number' },
        truncated: { type: 'boolean', description: 'true = 撞到上限，索引不完整' },
        requests: { type: 'number', description: '本次实际请求了几个文件夹' },
        indexPath: { type: 'string' },
        ok: { type: 'boolean' },
      },
      required: ['notebooks', 'notes', 'ok'],
    },
    render(args, value) {
      return [{
        type: 'text',
        text: `索引已重建：${value?.notebooks ?? 0} 个笔记本 / ${value?.notes ?? 0} 篇`
          + `${value?.truncated ? '（**撞到上限，不完整**）' : ''} · 请求 ${value?.requests ?? 0} 次\n${value?.indexPath ?? ''}`,
      }]
    },
    async executeImpl(args, runtime) {
      if (!runtime.api) throw fail({ code: 'api-missing', message: '宿主没有 api，无法重建索引' }, '重建索引')
      const result = await refreshIndex(runtime, {
        maxFolders: Number(args?.maxFolders) || undefined,
        maxNotes: Number(args?.maxNotes) || undefined,
        maxDepth: args?.maxDepth === undefined ? undefined : Number(args.maxDepth),
      })
      return {
        notebooks: result.notebooks.length,
        notes: result.notes.length,
        truncated: result.truncated === true,
        requests: result.requests,
        indexPath: indexPathOf(runtime.dshHome),
        ok: true,
      }
    },
    action: '重建索引',
  }, deps)
}

export function registerLocate(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_locate',
    description: '在**本地索引**里定位笔记，返回 token 与命中原由。文档按"什么时候/讲什么/在哪个本子"找，'
      + '所以除了 `q`，还可以只用 `notebook` 或 `sinceDays` 收窄（三者可组合；只给 facet 不给 q 就按时间倒序列出）。'
      + '索引过期（脏或 >30 分钟）会先自动重建一次（`refresh` 可强制）。**只读飞书、只写本机索引**；没命中再退回 `feishu_search`。',
    properties: {
      q: { type: 'string', description: '要找的标题/关键词（可省略，只用 facet）' },
      notebook: { type: 'string', description: '只在某个笔记本里找（路径子串，如「技术」或「工作 / 2026」）' },
      sinceDays: { type: 'number', description: '只看最近 N 天更新过的（1~3650）' },
      limit: { type: 'number', description: '返回条数，默认 10，上限 50' },
      refresh: { type: 'boolean', description: 'true = 先强制重建索引再查' },
    },
    required: [],
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        rebuilt: { type: 'boolean', description: '这次调用是否顺带重建了索引' },
        generatedAt: { type: 'number' },
        truncated: { type: 'boolean' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              notebookPath: { type: 'string' },
              type: { type: 'string' },
              score: { type: 'number' },
              why: { type: 'string' },
            },
            required: ['id', 'title'],
          },
        },
      },
      required: ['query', 'items'],
    },
    render(args, value) {
      const items = Array.isArray(value?.items) ? value.items : []
      if (!items.length) return [{ type: 'text', text: `索引里没有「${value?.query ?? ''}」${value?.rebuilt ? '（本轮已重建）' : ''}；可以试 feishu_search，或放宽 notebook/sinceDays` }]
      const lines = items.slice(0, 10).map((item) => `- ${item.title} · ${item.notebookPath || '根目录'} · ${item.why} → ${item.id}`)
      return [{ type: 'text', text: `找到 ${items.length} 条（${value?.rebuilt ? '重建后' : '来自索引'}）：\n${lines.join('\n')}` }]
    },
    isConcurrencySafe: () => true,
    async executeImpl(args, runtime) {
      const query = typeof args?.q === 'string' ? args.q.trim() : ''
      const notebook = typeof args?.notebook === 'string' ? args.notebook.trim() : ''
      const sinceDays = Number(args?.sinceDays) > 0 ? Math.min(3650, Math.round(Number(args.sinceDays))) : 0
      if (!query && !notebook && !sinceDays) {
        throw fail({ code: 'query-required', message: 'feishu_locate 需要 q / notebook / sinceDays 至少一个' }, '定位笔记')
      }
      const limit = Math.max(1, Math.min(50, Number(args?.limit) || 10))
      let index = await readIndex(runtime.dshHome)
      let rebuilt = false
      if (args?.refresh === true || needsRebuild(index)) {
        index = await refreshIndex(runtime)
        rebuilt = true
      }
      const items = queryIndex(index, query, { limit, notebook, sinceDays }).map((hit) => ({
        id: hit.id,
        title: hit.title,
        notebookPath: hit.notebookPath,
        type: hit.type,
        score: hit.score,
        why: hit.why,
      }))
      const facet = [query ? 'q=' + query : '', notebook ? 'notebook=' + notebook : '', sinceDays ? sinceDays + 'd' : '']
        .filter(Boolean).join(' ')
      return { query: facet, rebuilt, generatedAt: index.generatedAt, truncated: index.dirty === true, items }
    },
    action: '定位笔记',
  }, deps)
}
