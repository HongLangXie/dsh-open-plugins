/**
 * `feishu_sync_local` — pull the cloud notes into the local mirror, then rebuild the local views.
 *
 * This is the answer to "will it update by itself?": the plugin has no push channel from Feishu
 * (a desktop machine cannot receive webhooks), so freshness comes from pulling — on a timer
 * (`localSyncMinutes`, default 10) and right after every write. This tool is the manual trigger,
 * and it always rebuilds `INDEX.md` / `index.html` from what is now on disk.
 */
import { fail, toolsRegister } from './register.js'
import { MAX_DOCS_PER_SYNC, mirrorStats, readLocalBodies, syncLocalNotes } from './local-sync.js'
import { refreshIndex } from './tools-index.js'
import { readSettings } from './settings.js'

export function registerSyncLocal(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_sync_local',
    description: '云端与本地镜像双向对齐：本地改动推回云端；本地被外部删除的按云端恢复'
      + '只拉**有变化**的文档（比对更新时间），可重复跑。飞书无法主动推送（桌面机没有回调地址），所以同步由「定时拉取 + 写入后即时拉取」完成。'
      + '**只写本机、只读飞书**，不需要 confirm。',
    properties: {
      force: { type: 'boolean', description: 'true = 忽略更新时间，全部重拉一遍' },
      limit: { type: 'number', description: `本次最多拉几篇（默认 ${MAX_DOCS_PER_SYNC}）` },
      rebuild: { type: 'boolean', description: '默认 true：同步后重建 INDEX.md / index.html' },
    },
    required: [],
    schema: {
      type: 'object',
      properties: {
        scanned: { type: 'number', description: '云端共扫到多少篇' },
        fetched: { type: 'number', description: '本次真正拉下来的篇数' },
        removed: { type: 'number', description: '云端已删除、本地跟着删掉的篇数' },
        failed: { type: 'number' },
        mirrorFiles: { type: 'number', description: '本地镜像现在有几个 .md' },
        indexPath: { type: 'string' },
        ok: { type: 'boolean' },
      },
      required: ['fetched', 'mirrorFiles', 'ok'],
    },
    render(args, value) {
      return [{ type: 'text', text: `本地镜像：云端 ${value?.scanned ?? 0} 篇 · 本次更新 ${value?.fetched ?? 0} 篇`
        + `${value?.removed ? ` · 删除 ${value.removed}` : ''}${value?.failed ? ` · 失败 ${value.failed}` : ''}`
        + `\n镜像文件：${value?.mirrorFiles ?? 0} 个\n本地页面：${value?.indexPath ?? ''}` }]
    },
    isConcurrencySafe: () => false,
    async executeImpl(args, runtime) {
      if (!runtime.api) throw fail({ code: 'api-missing', message: '宿主没有 api，无法同步' }, '同步到本地')
      const settings = await readSettings(runtime.dshHome)
      const result = await syncLocalNotes({
        api: runtime.api,
        dshHome: runtime.dshHome,
        rootToken: String(settings.targetFolderToken || ''),
        limit: Math.max(1, Math.min(200, Number(args?.limit) || MAX_DOCS_PER_SYNC)),
        force: args?.force === true,
      })
      let indexPath = ''
      if (args?.rebuild !== false) {
        const bodies = await readLocalBodies(runtime.dshHome)
        const rebuilt = await refreshIndex(runtime, { bodies })
        indexPath = rebuilt.htmlPath
      }
      const stats = await mirrorStats(runtime.dshHome)
      return {
        scanned: result.scanned,
        fetched: result.fetched,
        removed: result.removed,
        failed: result.failed,
        mirrorFiles: stats.files,
        indexPath,
        ok: result.failed === 0,
      }
    },
    action: '同步到本地',
  }, deps)
}
