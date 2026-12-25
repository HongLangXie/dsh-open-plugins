/**
 * 工具面：让 AI 能主动记、查、改、删。
 *
 * 三条纪律（插件规范 第六节）：
 * 1. 返回值必须**无损 JSON**——可选字段的缺省值一律写 `null`，不留 `undefined`。
 * 2. 失败就抛，别返回 `null` 假装成功。
 * 3. `output.schema` **不许写联合类型**（`type: [...]`）——宿主只收单个 type 字符串，
 *    写了会让**整台工具全不注册**，而且假 ctx 测不出来。
 */
import { findDuplicate, planConsolidation, applyConsolidation } from './consolidate.js'
import { hashEntry, normalizeEntry } from './parse.js'
import { selectForInjection } from './budget.js'

/** 可空字段只写说明、不写 type（插件规范 第六节）。 */
const nullable = (description) => ({ description })

/**
 * @param {object} options
 * @param {object} options.ctx 宿主 ctx
 * @param {object} options.settings
 * @param {object} options.store
 * @param {object} [options.logger]
 * @returns {Array<Function>} 撤销函数
 */
export function registerTools({ ctx, settings, store, logger }) {
  const disposers = []
  const register = (definition) => {
    const dispose = ctx.tools.register(definition)
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  const text = (value) => [{ type: 'text', text: String(value ?? '') }]

  register({
    name: 'memory_list',
    description:
      '列出使用者的长期记忆（方向性偏好）。每条带 id、权重、来源。要改/删某条时先用它拿 id。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '最多返回几条，默认 50' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          total: { type: 'number' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                text: { type: 'string' },
                weight: { type: 'number' },
                source: { type: 'string' },
                updatedAt: nullable('string｜没有元数据时为 null'),
              },
              required: ['id', 'text', 'weight', 'source'],
            },
          },
          file: { type: 'string' },
        },
        required: ['total', 'entries', 'file'],
      },
      render(args, value) {
        if (!value?.total) return text('记忆库是空的。')
        const lines = value.entries.map((entry) => `- [${entry.id}] ${entry.text}`)
        return text(`共 ${value.total} 条（${value.file}）\n${lines.join('\n')}`)
      },
    },
    async execute(args) {
      const limit = Number.isFinite(args?.limit) && args.limit > 0 ? Math.floor(args.limit) : 50
      const memory = store.readMemory()
      return {
        total: memory.entries.length,
        entries: memory.entries.slice(0, limit).map((entry) => ({
          id: entry.id,
          text: entry.text,
          weight: entry.weight,
          source: entry.source,
          updatedAt: entry.updatedAt ?? null,
        })),
        file: store.location().memory,
      }
    },
  })

  register({
    name: 'memory_search',
    description: '在长期记忆里按关键词搜（不区分大小写，匹配正文）。找"有没有记过某件事"时用它。',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '关键词' },
        limit: { type: 'number', description: '最多返回几条，默认 20' },
      },
      required: ['q'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          total: { type: 'number' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                text: { type: 'string' },
                weight: { type: 'number' },
              },
              required: ['id', 'text', 'weight'],
            },
          },
        },
        required: ['query', 'total', 'entries'],
      },
      render(args, value) {
        if (!value?.total) return text(`没有匹配「${value?.query ?? ''}」的记忆。`)
        return text(value.entries.map((entry) => `- [${entry.id}] ${entry.text}`).join('\n'))
      },
    },
    async execute(args) {
      const query = String(args?.q ?? '').trim()
      if (!query) throw new Error('q 不能为空')
      const limit = Number.isFinite(args?.limit) && args.limit > 0 ? Math.floor(args.limit) : 20
      const needle = query.toLowerCase()
      const memory = store.readMemory()
      const hits = memory.entries
        .filter((entry) => entry.text.toLowerCase().includes(needle))
        .slice(0, limit)
        .map((entry) => ({ id: entry.id, text: entry.text, weight: entry.weight }))
      return { query, total: hits.length, entries: hits }
    },
  })

  register({
    name: 'memory_write',
    description:
      '把一条**使用者亲口确认过**的方向写进长期记忆。只记方向不记细节：' +
      '写"排查类任务先确认开关在当前板型是否生效"，不要写"某次排查把提交 X 当成了根因"。' +
      'AI 自己推断出来的方向请用 memory_propose，不要用这个。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '一条方向，一句话，不超过 100 字' },
        source: { type: 'string', description: '来源标记，默认 agent；使用者亲口说的写 user' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          action: { type: 'string' },
          total: { type: 'number' },
          duplicateOf: nullable('string｜与已有条目重复时为那条的 id'),
        },
        required: ['ok', 'id', 'action', 'total'],
      },
      render(args, value) {
        if (value?.action === 'duplicate') return text(`已存在（${value.duplicateOf}），没有重复写入。`)
        return text(`已写入记忆 ${value?.id}（共 ${value?.total} 条）。`)
      },
    },
    async execute(args) {
      const raw = normalizeEntry(args?.text)
      if (!raw) throw new Error('text 不能为空')
      const memory = store.readMemory()
      const duplicate = findDuplicate(raw, memory.entries, settings.dedupeThreshold)
      if (duplicate) {
        return { ok: true, id: duplicate.id, action: 'duplicate', total: memory.entries.length, duplicateOf: duplicate.id }
      }
      const next = [...memory.entries.map((entry) => ({ text: entry.text, weight: entry.weight, source: entry.source })), {
        text: raw,
        weight: 1,
        source: typeof args?.source === 'string' && args.source.trim() ? args.source.trim() : 'agent',
      }]
      const write = store.writeMemory(next, { expectedRevision: memory.revision })
      if (!write.ok) throw new Error(write.message ?? '写入失败')
      return { ok: true, id: hashEntry(raw), action: 'added', total: next.length, duplicateOf: null }
    },
  })

  register({
    name: 'memory_update',
    description: '改一条已有记忆的正文（按 id）。改完下一步请求就生效。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记忆 id（memory_list 给的）' },
        text: { type: 'string', description: '新的正文' },
      },
      required: ['id', 'text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          previous: { type: 'string' },
          total: { type: 'number' },
        },
        required: ['ok', 'id', 'previous', 'total'],
      },
      render(args, value) {
        return text(`已更新：${value?.previous ?? ''} → ${value?.id ?? ''}`)
      },
    },
    async execute(args) {
      const id = String(args?.id ?? '').trim()
      const nextText = normalizeEntry(args?.text)
      if (!id) throw new Error('id 不能为空')
      if (!nextText) throw new Error('text 不能为空')
      const memory = store.readMemory()
      const index = memory.entries.findIndex((entry) => entry.id === id)
      if (index < 0) throw new Error(`找不到记忆 ${id}`)
      const previous = memory.entries[index].text
      const next = memory.entries.map((entry, i) =>
        i === index ? { text: nextText, weight: entry.weight, source: entry.source } : { text: entry.text, weight: entry.weight, source: entry.source },
      )
      const write = store.writeMemory(next, { expectedRevision: memory.revision })
      if (!write.ok) throw new Error(write.message ?? '写入失败')
      return { ok: true, id: hashEntry(nextText), previous, total: next.length }
    },
  })

  register({
    name: 'memory_delete',
    description: '删一条记忆（按 id）。删掉的正文会进 archive.md，事后能查回来。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '记忆 id' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          removed: { type: 'string' },
          total: { type: 'number' },
        },
        required: ['ok', 'removed', 'total'],
      },
      render(args, value) {
        return text(`已删除：${value?.removed ?? ''}（剩 ${value?.total ?? 0} 条）`)
      },
    },
    async execute(args) {
      const id = String(args?.id ?? '').trim()
      if (!id) throw new Error('id 不能为空')
      const memory = store.readMemory()
      const index = memory.entries.findIndex((entry) => entry.id === id)
      if (index < 0) throw new Error(`找不到记忆 ${id}`)
      const removed = memory.entries[index].text
      const next = memory.entries
        .filter((_, i) => i !== index)
        .map((entry) => ({ text: entry.text, weight: entry.weight, source: entry.source }))
      const write = store.writeMemory(next, { expectedRevision: memory.revision })
      if (!write.ok) throw new Error(write.message ?? '写入失败')
      store.appendArchive([removed])
      return { ok: true, removed, total: next.length }
    },
  })

  register({
    name: 'memory_propose',
    description:
      '把一条**你推断出来的**方向放进待确认队列（不直接生效）。' +
      '使用者确认后才进正式记忆。只在你确信这是可复用的方向时用，宁可少提。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '一条方向，一句话' },
        reason: { type: 'string', description: '为什么觉得这是方向（给使用者看的一句话）' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          action: { type: 'string' },
          pending: { type: 'number' },
        },
        required: ['ok', 'id', 'action', 'pending'],
      },
      render(args, value) {
        if (value?.action === 'duplicate') return text('这条已经在待确认队列里了。')
        return text(`已提交待确认（${value?.id}），当前待确认 ${value?.pending} 条。`)
      },
    },
    async execute(args) {
      const raw = normalizeEntry(args?.text)
      if (!raw) throw new Error('text 不能为空')
      const pending = store.readPending()
      const duplicate = findDuplicate(raw, pending.entries, settings.dedupeThreshold)
      if (duplicate) {
        return { ok: true, id: duplicate.id, action: 'duplicate', pending: pending.entries.length }
      }
      const next = [
        ...pending.entries.map((entry) => ({ text: entry.text, origin: entry.origin, reason: entry.reason })),
        { text: raw, origin: 'agent', reason: typeof args?.reason === 'string' ? args.reason : null },
      ]
      const write = store.writePending(next)
      if (!write.ok) throw new Error(write.message ?? '写入失败')
      return { ok: true, id: hashEntry(raw), action: 'proposed', pending: next.length }
    },
  })

  register({
    name: 'memory_review',
    description:
      '看待确认队列，或确认/驳回某一条。action=list 只列；action=confirm 把某条转正；action=reject 丢掉某条。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'list（默认）| confirm | reject' },
        id: { type: 'string', description: 'confirm / reject 时要处理的 id' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          pending: { type: 'number' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                text: { type: 'string' },
                reason: nullable('string｜没有理由时为 null'),
              },
              required: ['id', 'text'],
            },
          },
          message: nullable('string｜confirm/reject 的结果说明'),
        },
        required: ['action', 'pending', 'entries'],
      },
      render(args, value) {
        if (value?.message) return text(value.message)
        if (!value?.pending) return text('待确认队列是空的。')
        const lines = value.entries.map((entry) => `- [${entry.id}] ${entry.text}${entry.reason ? `（${entry.reason}）` : ''}`)
        return text(`待确认 ${value.pending} 条：\n${lines.join('\n')}`)
      },
    },
    async execute(args) {
      const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : 'list'
      const pending = store.readPending()

      if (action === 'list') {
        return {
          action,
          pending: pending.entries.length,
          entries: pending.entries.map((entry) => ({ id: entry.id, text: entry.text, reason: entry.reason ?? null })),
          message: null,
        }
      }

      const id = String(args?.id ?? '').trim()
      if (!id) throw new Error('confirm / reject 需要 id')
      const target = pending.entries.find((entry) => entry.id === id)
      if (!target) throw new Error(`待确认队列里没有 ${id}`)

      const rest = pending.entries.filter((entry) => entry.id !== id)
      const pendingWrite = store.writePending(rest.map((entry) => ({ text: entry.text, origin: entry.origin, reason: entry.reason })))
      if (!pendingWrite.ok) throw new Error(pendingWrite.message ?? '写入待确认队列失败')

      if (action === 'reject') {
        return { action, pending: rest.length, entries: [], message: `已驳回：${target.text}` }
      }
      if (action !== 'confirm') throw new Error(`不认识的 action：${action}`)

      const memory = store.readMemory()
      const duplicate = findDuplicate(target.text, memory.entries, settings.dedupeThreshold)
      if (duplicate) {
        return { action, pending: rest.length, entries: [], message: `已确认，但记忆里已有同一条（${duplicate.id}），没有重复写入。` }
      }
      const next = [
        ...memory.entries.map((entry) => ({ text: entry.text, weight: entry.weight, source: entry.source })),
        { text: target.text, weight: 1, source: 'confirmed' },
      ]
      const write = store.writeMemory(next, { expectedRevision: memory.revision })
      if (!write.ok) throw new Error(write.message ?? '写入失败')
      return { action, pending: rest.length, entries: [], message: `已确认并写入：${target.text}` }
    },
  })

  register({
    name: 'memory_consolidate',
    description:
      '合并近重复记忆、把超量的低权重条目归档。默认只出计划（dryRun），给 apply:true 才真的改。',
    parameters: {
      type: 'object',
      properties: {
        apply: { type: 'boolean', description: 'true 才真的写盘；默认 false 只出计划' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          applied: { type: 'boolean' },
          before: { type: 'number' },
          kept: { type: 'number' },
          merged: { type: 'number' },
          archived: { type: 'number' },
          plan: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string' },
                text: { type: 'string' },
                into: nullable('string｜合并目标正文'),
              },
              required: ['action', 'text'],
            },
          },
        },
        required: ['applied', 'before', 'kept', 'merged', 'archived', 'plan'],
      },
      render(args, value) {
        const head = value?.applied ? '已整合' : '整合计划（未落盘）'
        const lines = (value?.plan ?? []).map((item) =>
          item.action === 'merge' ? `  合并：${item.text} → ${item.into ?? ''}` : `  归档：${item.text}`,
        )
        return text(
          `${head}：${value?.before ?? 0} 条 → 保留 ${value?.kept ?? 0}、合并 ${value?.merged ?? 0}、归档 ${value?.archived ?? 0}` +
            (lines.length ? `\n${lines.join('\n')}` : ''),
        )
      },
    },
    async execute(args) {
      const memory = store.readMemory()
      const plan = planConsolidation(memory.entries, {
        threshold: settings.consolidateThreshold,
        maxTotalEntries: settings.maxTotalEntries,
      })
      const planRows = [
        ...plan.merged.map((pair) => ({ action: 'merge', text: pair.from.text, into: pair.into.text })),
        ...plan.archived.map((entry) => ({ action: 'archive', text: entry.text, into: null })),
      ]

      if (args?.apply !== true) {
        return {
          applied: false,
          before: memory.entries.length,
          kept: plan.kept.length,
          merged: plan.merged.length,
          archived: plan.archived.length,
          plan: planRows,
        }
      }

      const result = applyConsolidation({ store, plan, expectedRevision: memory.revision })
      if (!result.ok) throw new Error(result.message ?? '整合失败')
      return {
        applied: true,
        before: memory.entries.length,
        kept: result.kept,
        merged: result.merged,
        archived: result.archived,
        plan: planRows,
      }
    },
  })

  register({
    name: 'memory_status',
    description: '看记忆库现状：文件在哪、多少条、注入预算用了多少、待确认几条。排障先看它。',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          dir: { type: 'string' },
          memoryFile: { type: 'string' },
          total: { type: 'number' },
          pending: { type: 'number' },
          injected: { type: 'number' },
          injectedChars: { type: 'number' },
          budgetChars: { type: 'number' },
          budgetEntries: { type: 'number' },
          readOk: { type: 'boolean' },
        },
        required: ['dir', 'memoryFile', 'total', 'pending', 'injected', 'injectedChars', 'budgetChars', 'budgetEntries', 'readOk'],
      },
      render(args, value) {
        return text(
          [
            `记忆目录：${value?.dir}`,
            `正式记忆：${value?.total ?? 0} 条（读盘${value?.readOk ? '正常' : '失败'}）`,
            `待确认：${value?.pending ?? 0} 条`,
            `本次注入：${value?.injected ?? 0} 条 / ${value?.injectedChars ?? 0} 字符（上限 ${value?.budgetEntries ?? 0} 条 / ${value?.budgetChars ?? 0} 字符）`,
          ].join('\n'),
        )
      },
    },
    async execute() {
      const memory = store.readMemory()
      const pending = store.readPending()
      const selected = selectForInjection(memory.entries, {
        maxChars: settings.maxChars,
        maxEntries: settings.maxEntries,
        maxCharsPerEntry: settings.maxCharsPerEntry,
      })
      const location = store.location()
      return {
        dir: location.dir,
        memoryFile: location.memory,
        total: memory.entries.length,
        pending: pending.entries.length,
        injected: selected.lines.length,
        injectedChars: selected.used,
        budgetChars: settings.maxChars,
        budgetEntries: settings.maxEntries,
        readOk: memory.ok,
      }
    },
  })

  try {
    logger?.info?.(`engram: 已注册 ${disposers.length} 个记忆工具`)
  } catch {
    // 日志失败不影响注册。
  }

  return disposers
}
