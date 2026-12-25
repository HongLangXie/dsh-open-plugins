/**
 * `feishu_reorg` — 按映射表把文档**移动到新位置**，缺失的用本机原文补建。
 *
 * 为什么需要它：重新分类的实质是"位置变了"，不是"内容重写"。用 move 而不是重建，
 * 才不会把已经脱敏的正文退回到含口令的原文。
 *
 * 输入：`reorg-v5.json`（`{ root, mappings: [{ id, docId, title, boxPath }] }`）
 * 幂等：建一个目录就落盘 token；已移动的记录进 done；目标目录里已有同名文档则不重复建。
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fail, toolsRegister } from './register.js'
import { markIndexDirty } from './index-store.js'

export function reorgStatePath(dshHome) {
  return path.join(dshHome, 'feishu', 'reorg-state.json')
}

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch { return fallback }
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 1)}\n`, 'utf8')
}

/** 从本机原文备份里取正文（去掉开头的 HTML 注释）。 */
async function originalBodyOf(dshHome, id) {
  const file = path.join(dshHome, 'feishu', 'youdao-originals', `${String(id).replace(/[^A-Za-z0-9_]/g, '_')}.md`)
  try {
    const raw = await readFile(file, 'utf8')
    return raw.replace(/^<!--[\s\S]*?-->\s*/, '').replace(/^# .*\n+/, '').trim()
  } catch {
    return ''
  }
}

export function registerReorg(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_reorg',
    description: '按映射表把飞书文档**移动到新目录**（位置重排，不重写正文）；映射里没有 docId 的用本机原文补建。'
      + '建一个目录就落盘 token、已处理的记入 done，可分批续跑（`limit`，默认 60）。**写操作**：要 confirm: true。',
    properties: {
      planFile: { type: 'string', description: '映射文件，默认 <DSH_HOME>/feishu/reorg-v5.json' },
      limit: { type: 'number', description: '本次最多处理多少条（默认 60，上限 200）' },
      foldersOnly: { type: 'boolean', description: 'true = 只建目录，不移动文档' },
      confirm: { type: 'boolean', description: '必须为 true' },
    },
    required: ['confirm'],
    schema: {
      type: 'object',
      properties: {
        foldersCreated: { type: 'number' },
        moved: { type: 'number' },
        created: { type: 'number' },
        skipped: { type: 'number' },
        remaining: { type: 'number' },
        total: { type: 'number' },
        failures: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, error: { type: 'string' } } } },
        ok: { type: 'boolean' },
      },
      required: ['moved', 'created', 'remaining', 'ok'],
    },
    render(args, value) {
      if (value?.dryRun) return [{ type: 'text', text: `只报告：${value.total} 条映射，目录 ${value.folders} 个。要真跑给 confirm: true。` }]
      return [{ type: 'text', text: [
        `目录：新建 ${value?.foldersCreated ?? 0}`,
        `文档：移动 ${value?.moved ?? 0} · 补建 ${value?.created ?? 0} · 跳过 ${value?.skipped ?? 0}`,
        `**剩余 ${value?.remaining ?? 0} / ${value?.total ?? 0}**`,
        value?.failures?.length ? `失败 ${value.failures.length}：${value.failures.slice(0, 3).map((item) => item.id + ' → ' + item.error).join('；')}` : '',
      ].filter(Boolean).join('\n') }]
    },
    isConcurrencySafe: () => false,
    async executeImpl(args, runtime) {
      if (!runtime.api) throw fail({ code: 'api-missing', message: '宿主没有 api' }, '重排位置')
      const planFile = typeof args?.planFile === 'string' && args.planFile
        ? args.planFile
        : path.join(runtime.dshHome, 'feishu', 'reorg-v5.json')
      const plan = await readJson(planFile, null)
      if (!plan || !Array.isArray(plan.mappings)) throw fail({ code: 'plan-missing', message: `找不到映射文件：${planFile}` }, '重排位置')
      const total = plan.mappings.length
      const limit = Math.max(1, Math.min(200, Number(args?.limit) || 60))

      if (args?.confirm !== true) {
        return { dryRun: true, total, folders: (plan.notebooks ?? []).length, moved: 0, created: 0, remaining: total, ok: true }
      }

      const stateFile = reorgStatePath(runtime.dshHome)
      const state = await readJson(stateFile, { folderTokens: {}, done: [] })
      state.folderTokens = state.folderTokens ?? {}
      state.done = state.done ?? []

      // 1) 目录：按层级建，建一个就写盘
      const rootName = String(plan.root ?? '飞书笔记')
      let foldersCreated = 0
      const wanted = new Set()
      for (const row of plan.mappings) {
        for (let depth = 1; depth <= row.boxPath.length; depth += 1) wanted.add(row.boxPath.slice(0, depth).join(' / '))
      }
      if (!state.folderTokens[rootName]) {
        const made = await runtime.api.createFolder({ name: rootName })
        state.folderTokens[rootName] = made.token
        foldersCreated += 1
        await writeJson(stateFile, state)
      }
      for (const full of [...wanted].sort((left, right) => left.split(' / ').length - right.split(' / ').length)) {
        if (state.folderTokens[full]) continue
        const parts = full.split(' / ')
        const parentKey = parts.slice(0, -1).join(' / ')
        const parentToken = parentKey ? state.folderTokens[parentKey] : state.folderTokens[rootName]
        const made = await runtime.api.createFolder({ name: parts[parts.length - 1], folderToken: parentToken || undefined })
        state.folderTokens[full] = made.token
        foldersCreated += 1
        await writeJson(stateFile, state)
      }

      if (args?.foldersOnly === true) {
        return { foldersCreated, moved: 0, created: 0, skipped: 0, remaining: total, total, failures: [], ok: true }
      }

      // 2) 文档：有 docId 就移动，没有就补建
      const done = new Set(state.done)
      let moved = 0
      let created = 0
      let skipped = 0
      const failures = []
      const titleCache = new Map()

      for (const row of plan.mappings) {
        if (done.has(row.id)) { skipped += 1; continue }
        if (moved + created >= limit) break
        const targetKey = row.boxPath.join(' / ')
        const targetToken = state.folderTokens[targetKey]
        if (!targetToken) { failures.push({ id: row.id, error: `目标目录不存在：${targetKey}` }); continue }
        try {
          if (row.docId) {
            await runtime.api.moveFile({ token: row.docId, folderToken: targetToken, docType: 'docx' })
            // 标题也回到原题（v4 期间被改过名）；失败不影响移动结果
            if (row.title && row.currentTitle && row.currentTitle !== row.title) {
              try { await runtime.api.renameFile({ token: row.docId, name: row.title, docType: 'docx' }) } catch (error) { failures.push({ id: row.id, error: 'rename: ' + String(error?.message ?? error) }) }
            }
            moved += 1
          } else {
            if (!titleCache.has(targetKey)) {
              const listing = await runtime.api.listFiles({ folderToken: targetToken, pageSize: 200 })
              titleCache.set(targetKey, new Set((listing?.files ?? []).map((file) => String(file?.name ?? '').trim())))
            }
            const names = titleCache.get(targetKey)
            if (names.has(String(row.title).trim())) { skipped += 1; done.add(row.id); continue }
            const doc = await runtime.api.createDoc({ title: row.title, folderToken: targetToken })
            const body = await originalBodyOf(runtime.dshHome, row.id)
            if (body) await runtime.api.appendText({ id: doc.documentId, text: body })
            names.add(String(row.title).trim())
            created += 1
          }
          done.add(row.id)
        } catch (error) {
          failures.push({ id: row.id, error: String(error?.message ?? error) })
        }
        state.done = [...done]
        await writeJson(stateFile, state)
      }

      await markIndexDirty(runtime.dshHome).catch(() => {})
      const remaining = Math.max(0, total - done.size)
      return { foldersCreated, moved, created, skipped, remaining, total, failures, ok: failures.length === 0 }
    },
    action: '重排位置',
  }, deps)
}
