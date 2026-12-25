/**
 * 聚合与契约组装：把记录摊成「按渠道 / 模型」的汇总，并拼成三方共用的那个结构。
 *
 * 口径（**定死，别改**，客户端与工具都按它读）：
 * - `input`      = `usage.inputTokens`（**未命中缓存**的输入）
 * - `output`     = `usage.outputTokens`（含 reasoning：`reasoningTokens` 是它的子集，**不再相加**）
 * - `cacheRead`  = `usage.cacheReadTokens`
 * - `cacheWrite` = 0（这两家 provider 至今没给过 `cacheWriteTokens`，照实写 0）
 * - `reasoning`  = `usage.reasoningTokens`，**只做参考，不进任何总数**
 * - `total`      = `input + output + cacheRead`，**自算**。
 *   不拿 `usage.totalTokens`：它是可选字段，且有记录根本没给（实测 15270 条里 12 条如此）。
 * - 分组键       = `provider + " / " + model`。两家渠道用同一个模型名，
 *   只按 `model` 分会把两个渠道混成一栏（实测 `deepseek/deepseek-v4.1-flash` 同时出自
 *   `provider-a` 与 `provider-b`）。
 * - 去重口径     = **会话与全局都按 `data.message.id` 去重**：同一逻辑会话可能有两份日志
 *   （`session-<uuid>` 与裸 `<uuid>`），会话那一支不去重就会出现「本会话 > 全部历史」。
 *
 * 设计说明与实测数据见 `../docs/DATA-SOURCES.md`。
 */
import { dedupeRecords, sessionIdAliases } from './collector.js'

/** 一个"月"按 30 天算（保留期只是窗口，不追求日历精确）。 */
const MONTH_MS = 30 * 24 * 60 * 60 * 1000

const TOTAL_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']

/**
 * 保留期窗口的起点（毫秒）。
 * @param {number} months 1~3（越界夹取；非数字回默认 3）
 * @param {number} [now]
 * @returns {number}
 */
export function windowStartMs(months, now = Date.now()) {
  const value = Number(months)
  const safe = Number.isFinite(value) ? Math.min(Math.max(Math.floor(value), 1), 3) : 3
  return now - safe * MONTH_MS
}

/**
 * 只留最近 N 个月（默认 3）。
 *
 * 注意一句实话：本机带用量的历史只覆盖 **2026-10-13 之后**（更早的日志已被回收），
 * 所以 `months: 3` 的意思是"以后能留三个月"，不是"现在真有三个月数据"。
 * 真正的最早时间看 `global.since`（它取**实际最早一条记录**，不是配置值）。
 *
 * @param {Array<object>} records
 * @param {number} [months]
 * @param {number} [now]
 * @returns {Array<object>}
 */
export function pruneOlderThan(records, months = 3, now = Date.now()) {
  const start = windowStartMs(months, now)
  return (records ?? []).filter((record) => Number(record?.at) >= start)
}

/** 一条记录该归到哪一栏（渠道 / 模型）。 */
export function groupKey(record) {
  const model = String(record?.model ?? '') || 'unknown'
  const provider = String(record?.provider ?? '') || 'unknown'
  return provider === 'unknown' ? model : `${provider} / ${model}`
}

/** 区间键 → 中文标签（有序；客户端自己内置同序表，别跨半边 import）。 */
export const RANGES = Object.freeze([
  ['90d', '近90天'], ['lastMonth', '上月'], ['thisMonth', '本月'], ['30d', '近30天'],
  ['7d', '近7天'], ['today', '今天'], ['yesterday', '昨天'],
])
const RANGE_LABELS = new Map(RANGES)
const DAY_MS = 24 * 60 * 60 * 1000
export function normalizeRange(key) { return RANGE_LABELS.has(key) ? key : '90d' }

/** 某毫秒所在**本地自然日**的 00:00。 */
function startOfDay(ms) {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 今天往回 offsetDays 个自然日的 00:00。 */
function startOfDayOffset(ms, offsetDays) {
  const d = new Date(ms)
  d.setDate(d.getDate() + offsetDays)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 某月的 1 日 00:00（offset=0 本月、-1 上月）。 */
function startOfMonth(ms, offset = 0) {
  const d = new Date(ms)
  d.setDate(1)
  d.setHours(0, 0, 0, 0)
  d.setMonth(d.getMonth() + offset)
  return d.getTime()
}

/**
 * 区间键 → `{ key, label, start, end }`（毫秒，**半开** `[start, end)`，本地自然日）。
 *
 * 非法键回落 `90d`，与 `normalizeRange` 同一套规则；`now` 只取一次。
 * @param {string} key
 * @param {number} [now]
 */
export function rangeWindow(key, now = Date.now()) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const safe = normalizeRange(key)
  const today = startOfDay(at)
  let start
  let end
  switch (safe) {
    case 'today':
      start = today
      end = at
      break
    case 'yesterday':
      start = startOfDayOffset(at, -1)
      end = today
      break
    case '7d':
      start = startOfDayOffset(at, -6)
      end = at
      break
    case 'thisMonth':
      start = startOfMonth(at, 0)
      end = at
      break
    case 'lastMonth':
      start = startOfMonth(at, -1)
      end = startOfMonth(at, 0)
      break
    case '30d':
      start = startOfDayOffset(at, -29)
      end = at
      break
    case '90d':
    default:
      start = startOfDayOffset(at, -89)
      end = at
      break
  }
  return { key: safe, label: RANGE_LABELS.get(safe), start, end }
}

/**
 * 汇总一组记录。
 *
 * @param {Array<object>} records
 * @returns {{
 *   requests:number, sessions:number,
 *   total:{input:number,output:number,cacheRead:number,cacheWrite:number,reasoning:number},
 *   models:Array<{model:string,requests:number,input:number,output:number,cacheRead:number,
 *                 cacheWrite:number,reasoning:number,firstAt:string|null,lastAt:string|null}>,
 *   since:string|null, until:string|null,
 * }}
 */
export function aggregate(records = []) {
  const total = zeroTotal()
  const groups = new Map()
  const sessions = new Set()
  let since = null
  let until = null
  let requests = 0

  for (const record of records) {
    const at = Number(record?.at)
    if (!Number.isFinite(at) || at <= 0) continue
    requests += 1
    if (since === null || at < since) since = at
    if (until === null || at > until) until = at
    if (typeof record?.sessionId === 'string' && record.sessionId) sessions.add(record.sessionId)

    const key = groupKey(record)
    let group = groups.get(key)
    if (!group) {
      group = { model: key, requests: 0, firstAt: null, lastAt: null, ...zeroTotal() }
      groups.set(key, group)
    }
    group.requests += 1
    if (group.firstAt === null || at < group.firstAt) group.firstAt = at
    if (group.lastAt === null || at > group.lastAt) group.lastAt = at
    for (const field of TOTAL_FIELDS) {
      const value = Number(record?.[field])
      if (!Number.isFinite(value) || value <= 0) continue
      group[field] += value
      total[field] += value
    }
  }

  const models = [...groups.values()]
    .map((group) => ({
      ...group,
      firstAt: iso(group.firstAt),
      lastAt: iso(group.lastAt),
      total: group.input + group.output + group.cacheRead,
    }))
    // 大的在前：界面与工具都只取前几行，排序在这里定一次，免得两处各排一套。
    .sort((a, b) => b.total - a.total || b.requests - a.requests)

  return {
    requests,
    sessions: sessions.size,
    total: { ...total, total: total.input + total.output + total.cacheRead },
    models,
    since: iso(since),
    until: iso(until),
  }
}

/**
 * 拼成 typert 远程服务 `tokenUsage.summary` 的返回结构（HTTP 路由刻意不做，**只有这里造**）。
 *
 * @param {{
 *   records:Array<object>, sessionId?:string|null, includeSubagentSessions?:boolean,
 *   retentionMonths?:number, range?:string, generatedAt?:string|null, stale?:boolean, now?:number,
 *   sessionUnavailable?:boolean,
 * }} input
 * @returns {object} 契约结构（`session` 在不传 sessionId 或这一维"读不到"时为 null；
 *   `range` 只作用于 `global`，`session` 不受它影响）
 */
export function buildSummary(input = {}) {
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now()
  const retentionMonths = input.retentionMonths ?? 3
  const start = windowStartMs(retentionMonths, now)
  const includeSubagent = input.includeSubagentSessions !== false
  const range = rangeWindow(input.range, now)

  // 保留期过滤 → `kept`：会话那一维就用它，**不受 range 影响**。
  const kept = []
  for (const record of input.records ?? []) {
    const at = Number(record?.at)
    if (!Number.isFinite(at) || at < start) continue
    // 子智能体会话：日志头部的 delegationDepth > 0。一个开关就能把它们算进/排除出全局。
    if (!includeSubagent && Number(record?.depth) > 0) continue
    kept.push(record)
  }

  // 全局：`kept` 里再按所选区间过滤（**先过滤、后 dedupeRecords**，不换顺序）。
  const inRange = kept.filter((record) => {
    const at = Number(record?.at)
    return at >= range.start && at < range.end
  })

  // 全局必须去重：seeded / forked 会话把父会话事件复制进了自己的日志。
  const global = aggregate(dedupeRecords(inRange))

  let session = null
  const wanted = typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : null
  // `sessionUnavailable` = 那一维**没读到**（单会话扫描超时/失败）。契约里 `session: null`
  // 本来就说"没有这一维"，所以别在这里编一个 0 冒充"本会话没有用量"。
  if (wanted && input.sessionUnavailable !== true) {
    const aliases = new Set(sessionIdAliases(wanted))
    const mine = kept.filter((record) => aliases.has(String(record?.sessionId ?? '')))
    // 会话这一支也必须去重：同一逻辑会话的两份日志（`session-<uuid>` / 裸 `<uuid>`）
    // 合起来会出现「本会话 > 全部历史」。
    const summary = aggregate(dedupeRecords(mine))
    session = {
      // 用**实际命中的**那个 id（会话 id 有 `session-<uuid>` / 裸 uuid 两套写法）；
      // 一条都没命中时退回调用方给的那个，好让界面知道自己问的是谁。
      sessionId: mine[0]?.sessionId ?? wanted,
      requests: summary.requests,
      total: summary.total,
      models: summary.models,
      since: summary.since,
      until: summary.until,
    }
  }

  return {
    generatedAt: input.generatedAt ?? new Date(now).toISOString(),
    stale: input.stale === true,
    // 所选区间（`global` 的口径就在它里面；`session` 不用它）。
    range: {
      key: range.key,
      label: range.label,
      start: iso(range.start),
      end: iso(range.end),
    },
    session,
    global: {
      since: global.since,
      until: global.until,
      sessions: global.sessions,
      requests: global.requests,
      total: global.total,
      models: global.models,
    },
    // 附加说明（**不改上面任何字段**）：让界面能解释"为什么数字是这样"。
    notes: {
      retentionMonths: Number(retentionMonths),
      rangeKey: range.key,
      rangeLabel: range.label,
      includeSubagentSessions: includeSubagent,
      // 本机历史只到今天往回一段，别让人以为"一年数据"就在这儿。
      coverageHint: '只统计会话日志里仍保留的 assistant/message 用量记录；更早的历史已被宿主回收。',
      grouping: 'provider / model',
      totals: 'total = input + output + cacheRead（不采用 usage.totalTokens）',
    },
  }
}

function zeroTotal() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }
}

function iso(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}
