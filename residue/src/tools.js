/**
 * agent 工具层。
 *
 * 三条纪律（设计文档第七节）：
 * 1. **审计只读**：模型能查，不能删。
 * 2. **清理默认只出计划**，`apply: true` 才动手，而且动的是"搬进隔离区"，不是删除。
 * 3. **彻底清空是最难做的动作**：要 `apply` + `confirm` 两个开关同时给，且只销毁隔离区里已有的批次。
 */
import { applyCleanup, getAudit, listQuarantine, planCleanup, purgeQuarantine, restoreQuarantine } from './operations.js'

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    details: {},
  },
  required: ['ok', 'summary'],
  additionalProperties: false,
}

function render(_args, value) {
  const lines = [String(value?.summary ?? '(没有输出)')]
  if (value?.details !== undefined) {
    lines.push('', '```json', JSON.stringify(value.details, null, 2), '```')
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function formatBytes(bytes) {
  if (!bytes) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function itemLine(item, index) {
  const size = item.bytes ? formatBytes(item.bytes).padStart(9) : ' '.repeat(9)
  return `${String(index + 1).padStart(3)}. ${size}  [${item.tier}] ${item.label}  ${item.detail ?? ''}`
}

/**
 * 注册工具。
 * @param {object} ctx 宿主上下文（需要 ctx.tools）
 * @param {{ dshHome: string, config?: object }} options
 */
export function registerTools(ctx, options = {}) {
  const dshHome = options.dshHome

  ctx.tools.register({
    name: 'residue_audit',
    description:
      '审计 DSH 里的插件残留（只读，不会删任何东西）：断链、超出保留数的安装日志、不对应任何已装插件的数据目录、旧配置副本、以及 profile 里"看起来像插件却不在依赖表里"的条目。按风险分档：safe=可批量清理，confirm=需逐个确认。判断残留的依据是"这台机器上装了哪些插件"。',
    parameters: {
      type: 'object',
      properties: {
        full: { type: 'boolean', description: '是否返回完整清单（默认只返回体积最大的若干项，避免刷屏）' },
        keepLogs: { type: 'number', description: '每个 profile 保留最近几个安装日志，默认 5' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args) {
      const result = await getAudit(dshHome, { keepLogs: args?.keepLogs })
      if (!result.ok) return { ok: false, summary: result.error.message }
      const audit = result.value
      const { summary, items } = audit

      const shown = args?.full === true ? items : items.slice(0, 30)
      const text = [
        `扫描 ${summary.profiles} 个 profile（已装包 ${summary.packages} 个）`,
        `安全档 ${summary.safeCount} 项${summary.danglingLinks ? `（其中 ${summary.danglingGroups} 组共 ${summary.danglingLinks} 个断链）` : ''}｜需确认 ${summary.confirmCount} 项`,
        summary.danglingLinks
          ? '⚠ 断链**不占空间**，它的问题是"看着像装着、其实指不到"——本机曾因此让一个插件在启动时拉不到模块。'
          : '',
        summary.reclaimableBytes ? `可回收空间约 ${formatBytes(summary.reclaimableBytes)}（只统计有体积的项）` : '',
        audit.quarantine?.batches ? `隔离区里已有 ${audit.quarantine.batches} 个批次、占 ${formatBytes(audit.quarantine.bytes)}（用 residue_batches 看）` : '',
        summary.byKind ? `按类型：${summary.byKind}` : '没有发现残留',
        '',
        ...(shown.length ? shown.map(itemLine) : ['（没有需要你决定的东西）']),
        !args?.full && items.length > shown.length ? `\n……还有 ${items.length - shown.length} 项，要全看就带 full: true 再查一次。` : '',
        '',
        '⚠ 本工具**只读**：不会删也不会搬。要清就用 `residue_clean`（默认只出计划）。',
      ].filter(Boolean).join('\n')

      return { ok: true, summary: text, details: { counts: audit.counts, summary, shown: shown.length, total: items.length, quarantine: audit.quarantine } }
    },
  })

  ctx.tools.register({
    name: 'residue_clean',
    description:
      '清理插件残留：把选中的东西**搬进隔离区**（不是删除，随时可以逐字节还原）。默认只出计划不动手，要真的搬必须给 apply: true。默认只动"安全"档（断链、超出保留数的安装日志）；要点名清"需确认"那些，用 targets 显式给路径。',
    parameters: {
      type: 'object',
      properties: {
        apply: { type: 'boolean', description: '必须显式 true 才真的搬进隔离区；默认 false 只出计划' },
        kinds: {
          type: 'array',
          items: { type: 'string' },
          description: '要清哪几类。**只接受安全档**：dangling-link / old-install-log（可批量）。其它类别（orphan-data-dir / empty-dir / stale-backup / undeclared-package / crash-backup）是启发式判定、可能命中活数据，**必须用 targets 逐个点名**，不能按类别批量清；传其它 kind 会被拒绝。',
        },
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: '显式点名的绝对路径（用它就能清"需确认"档里的具体项，例如某个孤儿数据目录）',
        },
        note: { type: 'string', description: '给这一批留个备注，方便以后在批次列表里认出它' },
        keepLogs: { type: 'number', description: '每个 profile 保留最近几个安装日志，默认 5' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args) {
      const selection = {
        kinds: args?.kinds,
        targets: args?.targets,
        note: args?.note,
        keepLogs: args?.keepLogs,
        apply: args?.apply === true,
      }
      if (!selection.apply) {
        const plan = await planCleanup(dshHome, selection)
        if (!plan.ok) return { ok: false, summary: plan.error.message }
        const value = plan.value
        const text = [
          '这是**计划**，还没有动任何东西。',
          `将要搬进隔离区：${value.items} 项（共 ${value.targets} 个路径、约 ${formatBytes(value.bytes)}）`,
          `范围：${value.kinds.join('、')}${value.selection.targets?.length ? ' + 你点名的路径' : ''}`,
          '',
          ...value.detail.slice(0, 30).map((item, index) => `${String(index + 1).padStart(3)}. [${item.kind}] ${item.label}${item.count > 1 ? `（${item.count} 个）` : ''} ${item.bytes ? formatBytes(item.bytes) : ''}`),
          value.unmatched?.length ? `\n⚠ 你点名的这 ${value.unmatched.length} 个路径在审计结果里没匹配上（已不存在、或已经不是那个类别）：\n${value.unmatched.map((target) => `  ${target}`).join('\n')}` : '',
          '',
          '要真的清，就再调用一次并带上 `apply: true`。**搬进隔离区是可还原的**：数据一个字节都不会丢。',
        ].filter(Boolean).join('\n')
        return { ok: true, summary: text, details: value }
      }
      const result = await applyCleanup(dshHome, selection)
      if (!result.ok) return { ok: false, summary: result.error.message }
      const value = result.value
      const text = [
        `已搬进隔离区：**批次 ${value.batch}**`,
        `${value.moved} 项、约 ${formatBytes(value.bytes)}（其中链接 ${value.links} 个）`,
        value.skipped?.length ? `⚠ 有 ${value.skipped.length} 项没搬动（见 details，原样留在原地）` : '',
        value.unmatched?.length ? `⚠ 你点名的这 ${value.unmatched.length} 个路径没匹配上、**没有被清**：\n${value.unmatched.map((target) => `  ${target}`).join('\n')}` : '',
        '',
        `要还原：residue_batches 用 action=restore、batch=${value.batch}、apply=true（先不带 apply 可以看计划）。`,
        '**注意**：现在还什么都没被销毁——包括以后"彻底清空"也只销毁隔离区里已经搬进去的批次。',
      ].filter(Boolean).join('\n')
      return { ok: true, summary: text, details: { batch: value.batch, moved: value.moved, bytes: value.bytes, skipped: value.skipped, unmatched: value.unmatched } }
    },
  })

  ctx.tools.register({
    name: 'residue_batches',
    description:
      '管理隔离区里的批次：列出（action=list）、还原（action=restore，把东西搬回原位并逐字节校验）、彻底清空（action=purge，**不可恢复**，需要 apply 与 confirm 两个开关）。还原与清空都默认只出计划。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'restore', 'purge'], description: '要做什么，默认 list' },
        batch: { type: 'string', description: '批次号（restore / purge 必填）' },
        apply: { type: 'boolean', description: 'restore / purge 必须显式 true 才真的动手' },
        force: { type: 'boolean', description: 'restore 时允许覆盖原位已有的东西（默认不覆盖，报 target-exists）' },
        confirm: { type: 'boolean', description: 'purge 必须同时给 apply=true 与 confirm=true——这是唯一的不可恢复动作' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args) {
      const action = ['list', 'restore', 'purge'].includes(args?.action) ? args.action : 'list'

      if (action === 'list') {
        const result = await listQuarantine(dshHome)
        if (!result.ok) return { ok: false, summary: result.error.message }
        const { batches, bytes, files } = result.value
        const text = batches.length
          ? ['隔离区里的批次（新的在前）：', '', ...batches.map((batch) => `  ${batch.id}  ${batch.createdAt ?? '(没有清单)'}  ${batch.totals ? `${batch.totals.count} 项 / ${formatBytes(batch.totals.bytes)}` : '内容不认识'}${batch.note ? `  —— ${batch.note}` : ''}`), '', `共占 ${formatBytes(bytes)}（${files} 个文件）。`].join('\n')
          : '隔离区是空的。'
        return { ok: true, summary: text, details: { batches, bytes, files } }
      }

      if (action === 'restore') {
        const result = await restoreQuarantine(dshHome, args?.batch, { apply: args?.apply === true, force: args?.force === true })
        if (!result.ok) return { ok: false, summary: result.error.message }
        const value = result.value
        if (!value.applied) {
          return { ok: true, summary: [`这是还原**计划**，还没有动任何东西。`, `批次 ${value.batch}：将还原 ${value.count} 项。`, value.missing?.length ? `⚠ 其中 ${value.missing.length} 项在隔离区里找不到了（见 details）` : '', '', '要真的还原，再调用一次并带上 apply: true。'].filter(Boolean).join('\n'), details: value }
        }
        const text = [
          `还原完成：${value.restored.length} 项已逐字节校验后搬回原位。`,
          value.failed.length ? `⚠ ${value.failed.length} 项没还原（原样留在隔离区里，数据没丢）：\n${value.failed.map((item) => `  ${item.originalPath} → ${item.reason}`).join('\n')}` : '',
        ].filter(Boolean).join('\n')
        return { ok: true, summary: text, details: value }
      }

      const result = await purgeQuarantine(dshHome, args?.batch, { apply: args?.apply === true, confirm: args?.confirm === true })
      if (!result.ok) return { ok: false, summary: result.error.message }
      return { ok: true, summary: result.value.message, details: result.value }
    },
  })
}
