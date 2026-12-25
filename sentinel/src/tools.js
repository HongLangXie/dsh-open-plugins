/**
 * agent 工具层：**只读查询 + 一次显式清空**。
 *
 * 看护插件的价值全在"能问出'最近有没有轮没跑完'"。所以这里的工具要能回答两件事：
 *   1. **本次进程**里观察到的事故（内存里的计数）；
 *   2. **历史**事故（磁盘账本，含上次进程留下的——崩溃后这才是最有用的信息）。
 */
import { unfinishedFrom } from './journal.js'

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
  if (value?.details !== undefined) lines.push('', '```json', JSON.stringify(value.details, null, 2), '```')
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 一条事故说成一行。 */
function incidentLine(incident) {
  const when = String(incident.at ?? '').replace('T', ' ').replace(/\..+$/, '')
  return `${when}  [${incident.severity}] ${incident.kind}  会话 ${shortId(incident.sessionId)}  回合 ${incident.turn ?? '?'}\n    ${incident.detail ?? ''}`
}

function shortId(id) {
  const text = String(id ?? '-')
  return text.length > 12 ? `${text.slice(0, 8)}…` : text
}

/**
 * 清空账本的**唯一一份后端逻辑**：工具 `sentinel_clear` 与设置页的「清空账本」按钮都走它。
 *
 * 为什么要抽出来：设置页不许自己再写一套清空（那会让"要不要 confirm"这种边界在两处各长一版，
 * 早晚分叉）。界面上的"二次确认"是**界面自己的**一层，后端这一道 `confirm: true` 依旧照旧。
 *
 * @param {{ journal: object, stats: () => object }} deps
 * @param {{ confirm?: boolean }} [args]
 */
export async function clearLedger(deps, args) {
  if (args?.confirm !== true) {
    const stats = deps.stats()
    return {
      ok: true,
      summary: `还没清（要显式 confirm: true）。账本现有 ${stats.total} 条事故。`,
      details: { stats, cleared: false },
    }
  }
  await deps.journal.clear()
  return { ok: true, summary: '看护账本已清空（内存与磁盘）。', details: { cleared: true } }
}

/**
 * 注册工具。
 * @param {object} ctx 宿主上下文（需要 ctx.tools）
 * @param {{ dshHome: string, journal: object, stats: () => object, config: object }} deps
 */
export function registerTools(ctx, deps) {
  ctx.tools.register({
    name: 'sentinel_status',
    description:
      '看护状态（只读）：本次进程里观察到多少轮"没跑完"，以及历史账本里最近的事故（含上次进程崩溃/退出前留下的）。判据是宿主事件：状态回到 idle 却还有回合没收到 turn/end、回合以 error/interrupted 收尾、agent/error、api-session/error、以及 running 但长时间无事件。**人主动打断不算事故**（已排除）。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '历史账本返回多少条（默认 20，最多 200）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args) {
      const limit = Math.min(Math.max(Number(args?.limit) || 20, 1), 200)
      const recent = await deps.journal.list({ limit })
      const stats = deps.stats()
      const unfinished = unfinishedFrom(recent)

      const text = [
        stats.watching === 0
          ? '还没看到任何会话（本次进程里没有事件经过）。'
          : `正在看 ${stats.watching} 个会话；本次进程已记 ${stats.recorded} 条事故。`,
        `账本总共 ${stats.total} 条，其中高严重度（= 真的没跑完）${unfinished.length} 条。`,
        stats.lastEventAt ? `最近一次事件：${stats.lastEventAt}` : '',
        '',
        recent.length ? '最近的事故（新的在前）：' : '账本里还没有事故。',
        ...recent.map(incidentLine),
        '',
        '⚠ 本工具只读。清空账本用 sentinel_clear。',
      ].filter(Boolean).join('\n')

      return { ok: true, summary: text, details: { stats, shown: recent.length, unfinished: unfinished.length } }
    },
  })

  ctx.tools.register({
    name: 'sentinel_clear',
    description: '清空看护账本（内存与磁盘一起）。**这是会写盘的动作**，要显式调用；通常在人已经看过账本、确认不需要留证时用。',
    parameters: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: '必须显式 true 才会真的清空' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args) {
      return clearLedger(deps, args)
    },
  })
}
