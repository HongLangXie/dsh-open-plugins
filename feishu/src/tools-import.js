/**
 * `feishu_import_apply` — run a migration plan (folders → notes → optionally retire old docs).
 *
 * Read-only by default in spirit: without `confirm` it only reports what it would do. With
 * `confirm: true` it creates folders/documents, bounded by `limit` per call, and records what it
 * finished so the next call continues instead of starting over.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fail, toolsRegister } from './register.js'
import { DEFAULT_LIMIT, MAX_LIMIT, createNotes, ensureFolders, planPath, readStateJson, retireDocuments, statePath, writeStateJson } from './import-plan.js'
import { markIndexDirty } from './index-store.js'

export function registerImportApply(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_import_apply',
    description: '执行迁移计划（`<DSH_HOME>/feishu/import-plan-v2.json`）：先按 `boxPath` 建笔记本树，再逐篇建文档（标题=笔记标题，正文=原内容）。'
      + '**分批**（`limit`，默认 20）：剩下多少、下次接着跑，靠状态文件 `import-state-v2.json`；同名文档已存在就跳过（可安全重跑）。'
      + '`retireOld: true` 会把计划里 `retire` 列的旧文档删进回收站（那一步也在 confirm 之后）。**写操作**：要 confirm: true。',
    properties: {
      limit: { type: 'number', description: `本次最多建几篇（默认 ${DEFAULT_LIMIT}，上限 ${MAX_LIMIT}）` },
      foldersOnly: { type: 'boolean', description: 'true = 只建笔记本树，不建笔记' },
      retireOld: { type: 'boolean', description: 'true = 顺带把旧文档（计划里的 retire）删进回收站' },
      retireLimit: { type: 'number', description: '本次最多删几个旧对象（默认 120，避免一次调用过久）' },
      planFile: { type: 'string', description: '可选的计划文件路径，默认 import-plan-v2.json' },
      confirm: { type: 'boolean', description: '必须为 true，否则只报告不执行' },
    },
    required: ['confirm'],
    schema: {
      type: 'object',
      properties: {
        foldersCreated: { type: 'number' },
        foldersReused: { type: 'number' },
        notesCreated: { type: 'number' },
        notesSkipped: { type: 'number' },
        remaining: { type: 'number', description: '按计划还剩多少篇没建（0 = 迁移完成）' },
        totalNotes: { type: 'number' },
        failures: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, error: { type: 'string' } } } },
        retired: { type: 'number' },
        ok: { type: 'boolean' },
      },
      required: ['notesCreated', 'remaining', 'ok'],
    },
    render(args, value) {
      if (value?.dryRun) {
        return [{ type: 'text', text: `**只报告，未执行**（没给 confirm）\n计划：笔记本 ${value.folders} 个 / 笔记 ${value.totalNotes} 篇\n`
          + '要真跑请带 `confirm: true`。' }]
      }
      const lines = [
        `笔记本：新建 ${value?.foldersCreated ?? 0} / 复用 ${value?.foldersReused ?? 0}`,
        `笔记：本次新建 ${value?.notesCreated ?? 0}，跳过 ${value?.notesSkipped ?? 0}，**剩余 ${value?.remaining ?? 0} / ${value?.totalNotes ?? 0}**`,
      ]
      if (value?.retired) lines.push(`旧文档：已删 ${value.retired} 篇`)
      if (value?.failures?.length) lines.push(`失败 ${value.failures.length} 条：${value.failures.slice(0, 3).map((item) => item.title + ' → ' + item.error).join('；')}`)
      return [{ type: 'text', text: lines.join('\n') }]
    },
    async executeImpl(args, runtime) {
      const planFile = typeof args?.planFile === 'string' && args.planFile ? args.planFile : planPath(runtime.dshHome)
      const plan = await readStateJson(planFile, null)
      if (!plan || !Array.isArray(plan.notes)) {
        throw fail({ code: 'plan-missing', message: `找不到计划文件或格式不对：${planFile}` }, '执行迁移')
      }
      const limit = Math.max(1, Math.min(MAX_LIMIT, Number(args?.limit) || DEFAULT_LIMIT))
      const totalNotes = plan.notes.length

      if (args?.confirm !== true) {
        return {
          dryRun: true, folders: (plan.notebooks ?? []).length, totalNotes, notesCreated: 0, remaining: totalNotes, ok: true,
        }
      }

      if (!runtime.api) throw fail({ code: 'api-missing', message: '宿主没有 api，无法执行迁移' }, '执行迁移')

      const stateFile = statePath(runtime.dshHome)
      const state = await readStateJson(stateFile, { folderTokens: {}, done: [] })
      const folders = await ensureFolders({
        api: runtime.api,
        plan,
        state,
        // 每建一个就写盘，重跑去重（否则网络失败后整批重建 → 同名文件夹）
        onFolderToken: async (key, token) => {
          state.folderTokens = { ...(state.folderTokens ?? {}), [key]: token }
          await writeStateJson(stateFile, state)
        },
      })
      state.folderTokens = folders.tokens
      await writeStateJson(stateFile, state)

      let notesCreated = 0
      let notesSkipped = 0
      let failures = []
      if (args?.foldersOnly !== true) {
        const result = await createNotes({ api: runtime.api, plan, state, limit })
        state.done = result.finished
        await writeStateJson(stateFile, state)
        notesCreated = result.created
        notesSkipped = result.skipped
        failures = result.failed
      }

      let retired = 0
      if (args?.retireOld === true && Array.isArray(plan.retire) && plan.retire.length) {
        const cap = Math.max(1, Math.min(400, Number(args?.retireLimit) || 120))
        // 只处理 still-existing 的部分：已经删掉的会在结果里标 failure，不重复算
        const pending = plan.retire.filter((item) => !(state.retired ?? []).includes(item.id)).slice(0, cap)
        const result = await retireDocuments({ api: runtime.api, plan: { retire: pending } })
        state.retired = [...new Set([...(state.retired ?? []), ...result.retired])]
        await writeStateJson(stateFile, state)
        retired = result.retired.length
        if (result.failed.length) failures = failures.concat(result.failed.map((item) => ({ title: item.id, error: item.error })))
      }

      await markIndexDirty(runtime.dshHome).catch(() => {})
      const done = new Set(state.done ?? [])
      const remaining = Math.max(0, totalNotes - done.size)
      // 记录一份人类可读的进度，方便随时确认迁移到哪了
      const progressFile = path.join(runtime.dshHome, 'feishu', 'import-progress.md')
      await mkdir(path.dirname(progressFile), { recursive: true })
      await writeFile(progressFile, [
        '# 迁移进度', '',
        `- 计划：${planFile}`,
        `- 进度：${done.size} / ${totalNotes}（剩余 ${remaining}）`,
        `- 更新时间：${new Date().toISOString()}`,
        '',
      ].join('\n'), 'utf8')

      return {
        foldersCreated: folders.created,
        foldersReused: folders.reused,
        notesCreated,
        notesSkipped,
        remaining,
        totalNotes,
        failures,
        retired,
        ok: failures.length === 0,
      }
    },
    action: '执行迁移计划',
  }, deps)
}
