/**
 * `feishu_restore_bodies` — 用本机原文**补全**飞书正文（整篇覆盖，含明文口令）。
 *
 * 背景：2026-11-10 使用者明确要求"不要脱敏"——存在云端的密码本来就不重要，
 * 把密码换成「见凭据服务」等于逼他回旧笔记里翻。这个工具把被脱敏的正文用原文覆盖回来。
 *
 * 输入：`restore-list.json` = `[{ docId, sourceId }]`（docId=飞书文档，sourceId=有道云原文 id）
 * 行为：逐个读 `<DSH_HOME>/feishu/youdao-originals/<sourceId>.md`，剥掉头部注释，`replaceDoc` 覆盖。
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fail, toolsRegister } from './register.js'
import { markIndexDirty } from './index-store.js'

/** 原文备份里的正文（去掉开头 HTML 注释与重复的一级标题）。 */
export async function originalBody(dshHome, sourceId) {
  const file = path.join(dshHome, 'feishu', 'youdao-originals', `${String(sourceId).replace(/[^A-Za-z0-9_]/g, '_')}.md`)
  const raw = await readFile(file, 'utf8')
  return raw.replace(/^<!--[\s\S]*?-->\s*/, '').replace(/^# .*\n+/, '').trim()
}

export function registerRestoreBodies(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_restore_bodies',
    description: '用本机原文备份**补全飞书正文**（整篇覆盖，含明文口令——使用者要求不脱敏）。'
      + '清单来自 `restore-list.json`：`[{ docId, sourceId }]`；分批（`limit`）。**写操作**：要 confirm: true。',
    properties: {
      limit: { type: 'number', description: '本次最多补几篇（默认 20）' },
      dryRun: { type: 'boolean', description: 'true = 只报告会补哪些，不写' },
      confirm: { type: 'boolean', description: '必须为 true，否则只报告' },
    },
    required: ['confirm'],
    schema: {
      type: 'object',
      properties: {
        restored: { type: 'number' },
        failed: { type: 'array', items: { type: 'object', properties: { docId: { type: 'string' }, error: { type: 'string' } } } },
        remaining: { type: 'number' },
        total: { type: 'number' },
        ok: { type: 'boolean' },
      },
      required: ['restored', 'remaining', 'ok'],
    },
    render(args, value) {
      return [{ type: 'text', text: `补全正文：${value?.restored ?? 0} 篇` +
        `${value?.failed?.length ? ` · 失败 ${value.failed.length}` : ''} · 剩余 ${value?.remaining ?? 0}/${value?.total ?? 0}` }]
    },
    async executeImpl(args, runtime) {
      if (!runtime.api) throw fail({ code: 'api-missing', message: '宿主没有 api' }, '补全正文')
      const listFile = path.join(runtime.dshHome, 'feishu', 'restore-list.json')
      let list = []
      try {
        list = JSON.parse(await readFile(listFile, 'utf8'))
      } catch {
        throw fail({ code: 'list-missing', message: `找不到清单：${listFile}` }, '补全正文')
      }
      if (!Array.isArray(list) || !list.length) throw fail({ code: 'list-empty', message: '清单是空的' }, '补全正文')
      const limit = Math.max(1, Math.min(200, Number(args?.limit) || 20))

      if (args?.confirm !== true || args?.dryRun === true) {
        return { dryRun: true, restored: 0, remaining: list.length, total: list.length, ok: true }
      }

      let restored = 0
      const failed = []
      for (const item of list.slice(0, limit)) {
        try {
          const body = await originalBody(runtime.dshHome, item.sourceId)
          if (!body) throw new Error('原文为空')
          await runtime.api.replaceDoc({ id: item.docId, text: body })
          restored += 1
        } catch (error) {
          failed.push({ docId: String(item.docId), error: String(error?.message ?? error) })
        }
      }
      await markIndexDirty(runtime.dshHome).catch(() => {})
      return { restored, failed, remaining: Math.max(0, list.length - restored), total: list.length, ok: failed.length === 0 }
    },
    action: '补全正文',
  }, deps)
}
