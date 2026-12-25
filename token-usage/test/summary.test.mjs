/**
 * 聚合与契约组装（`src/summary.js`）的测试。
 *
 * 口径是**定死**的（客户端与工具都按它读），所以这里钉的都是数字口径：
 *   - `total = input + output + cacheRead`，`reasoning` 只做参考、**不进任何总数**；
 *   - 分组键是 `provider / model`：两家渠道共用同一个模型名，只按 model 分会混成一栏；
 *   - 全局必须按 `messageId` 去重（seeded / forked 会话会复制父会话事件）；
 *   - `global.since` 是**实际最早一条记录**，不是配置的保留期窗口起点；
 *   - 保留期窗口夹在 **1~3 个月**（默认 3）；`range` 只作用于 `global`（先保留期、再所选区间），
 *     **`session` 不受 `range` 影响**。
 *
 * 跑：node --test --test-isolation=none test/summary.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { aggregate, buildSummary, groupKey, pruneOlderThan, rangeWindow, windowStartMs } from '../src/summary.js'

const MONTH_MS = 30 * 24 * 60 * 60 * 1000
const UUID = '3a08cfc2-3df8-486a-9d02-1c249ac5b9b9'
const MODEL = 'deepseek-v4.1-flash'
const iso = (ms) => new Date(ms).toISOString()

/** 一条用量记录（形状与 `collector` 交出来的一致）。 */
const record = (over = {}) => ({
  at: 0,
  provider: 'provider-a',
  model: MODEL,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  messageId: null,
  sessionId: null,
  depth: 0,
  ...over,
})

test('groupKey：同名 model 不同 provider 不能合成一栏', () => {
  const a = groupKey(record({ provider: 'provider-a', model: MODEL }))
  const b = groupKey(record({ provider: 'provider-b', model: MODEL }))
  assert.equal(a, `provider-a / ${MODEL}`)
  assert.equal(b, `provider-b / ${MODEL}`)
  assert.notEqual(a, b, '只按 model 分栏会把两个渠道混在一起（实测踩过）')

  const summary = aggregate([
    record({ at: 1, provider: 'provider-a', model: MODEL, input: 100 }),
    record({ at: 2, provider: 'provider-b', model: MODEL, input: 50 }),
  ])
  assert.equal(summary.models.length, 2, '两个渠道各占一栏')

  assert.equal(groupKey(record({ provider: '', model: 'plain-model' })), 'plain-model', '缺 provider 只看 model')
  assert.equal(groupKey(record({ provider: '', model: '' })), 'unknown', '全缺时用 unknown，别让键变成空串')
})

test('aggregate：total = input + output + cacheRead（reasoning 不进总数），按 total 降序', () => {
  const t1 = Date.UTC(2026, 0, 10)
  const t2 = Date.UTC(2026, 0, 20)
  const t3 = Date.UTC(2026, 0, 21)
  const rows = [
    record({ at: t1, input: 100, output: 50, cacheRead: 10, cacheWrite: 3, reasoning: 7, sessionId: 'session-a', messageId: 'm-a' }),
    record({ at: t2, input: 200, sessionId: 'session-b', messageId: 'm-b' }),
    record({ at: t3, provider: 'provider-b', input: 1, output: 2, cacheRead: 3, reasoning: 100, sessionId: 'session-a', messageId: 'm-c' }),
  ]
  const summary = aggregate(rows)

  assert.equal(summary.requests, 3)
  assert.equal(summary.sessions, 2, '同一个会话的两条只算一个会话')
  assert.deepEqual(summary.total, {
    input: 301, output: 52, cacheRead: 13, cacheWrite: 3, reasoning: 107, total: 366,
  })
  assert.equal(summary.total.total, summary.total.input + summary.total.output + summary.total.cacheRead, 'total 自算')
  assert.equal(summary.total.reasoning, 107, 'reasoning 只做参考')

  assert.equal(summary.models.length, 2)
  assert.equal(summary.models[0].model, `provider-a / ${MODEL}`)
  assert.equal(summary.models[0].total, 360)
  assert.equal(summary.models[0].requests, 2)
  assert.equal(summary.models[1].total, 6)
  assert.ok(summary.models[0].total > summary.models[1].total, '按 total 降序')
  for (const group of summary.models) {
    assert.equal(group.total, group.input + group.output + group.cacheRead, `${group.model} 的 total 也要自算`)
  }
  assert.equal(summary.models[0].firstAt, iso(t1))
  assert.equal(summary.models[0].lastAt, iso(t2))
  assert.equal(summary.since, iso(t1), 'since 是最早一条')
  assert.equal(summary.until, iso(t3), 'until 是最晚一条')

  const withJunk = aggregate([...rows, record({ at: Number.NaN, input: 999 }), record({ at: 0, input: 999 })])
  assert.equal(withJunk.requests, 3, '没有合法时间戳的不计数')
  assert.equal(withJunk.total.input, 301)
})

test('windowStartMs：夹在 1~3 个月（0/-5 抬到 1，100 压到 3，非数字回默认 3）', () => {
  const now = Date.UTC(2026, 9, 22, 12)
  assert.equal(windowStartMs(0, now), now - MONTH_MS, '0 抬到 1 个月')
  assert.equal(windowStartMs(-5, now), now - MONTH_MS, '负数也抬到 1 个月')
  assert.equal(windowStartMs(1, now), now - MONTH_MS)
  assert.equal(windowStartMs(2, now), now - 2 * MONTH_MS, '区间内的档位照原样用')
  assert.equal(windowStartMs(3, now), now - 3 * MONTH_MS)
  assert.equal(windowStartMs(100, now), now - 3 * MONTH_MS, '100 压到 3 个月')
  assert.equal(windowStartMs('abc', now), now - 3 * MONTH_MS, '非数字回到默认 3 个月')
  assert.equal(windowStartMs(undefined, now), now - 3 * MONTH_MS)
  assert.equal(windowStartMs(Number.NaN, now), now - 3 * MONTH_MS)
  assert.equal(windowStartMs({}, now), now - 3 * MONTH_MS)

  for (const months of [0, -5, 1, 2, 3, 100, 'abc', undefined, null, Number.NaN, {}, []]) {
    const start = windowStartMs(months, now)
    assert.ok(Number.isFinite(start), `${String(months)} 的窗口起点必须是有限数`)
    assert.ok(
      start <= now - MONTH_MS && start >= now - 3 * MONTH_MS,
      `${String(months)} 的窗口起点必须落在 1~3 个月之间`,
    )
  }
})

test('pruneOlderThan：窗口外的丢掉，恰好在起点上的留下（默认 3 个月）', () => {
  const now = Date.UTC(2026, 9, 22)
  const start = windowStartMs(undefined, now)
  assert.equal(start, windowStartMs(3, now), '不传月份 = 保留 3 个月')

  const records = [record({ at: start - 1 }), record({ at: start }), record({ at: now })]
  const kept = pruneOlderThan(records, undefined, now)
  assert.equal(kept.length, 2)
  assert.deepEqual(kept.map((item) => item.at), [start, now])

  const twoMonths = pruneOlderThan(records, 2, now)
  assert.deepEqual(twoMonths.map((item) => item.at), [now], '显式 2 个月比默认窗口窄')

  assert.deepEqual(pruneOlderThan([], undefined, now), [])
  assert.deepEqual(pruneOlderThan(null, undefined, now), [])
})

test('rangeWindow：本地自然日半开区间 [start, end)（90d/lastMonth/thisMonth/30d/7d/today/yesterday）', () => {
  const now = new Date(2026, 9, 22, 15, 30).getTime()
  const day = (y, m, d) => new Date(y, m, d).getTime()

  const expect = (key, label, start, end) => {
    const win = rangeWindow(key, now)
    assert.equal(win.key, key, `${key} 的 key`)
    assert.equal(win.label, label, `${key} 的 label`)
    assert.equal(win.start, start, `${key} 的 start`)
    assert.equal(win.end, end, `${key} 的 end`)
  }

  expect('90d', '近90天', day(2026, 6, 25), now)
  expect('lastMonth', '上月', day(2026, 8, 1), day(2026, 9, 1))
  expect('thisMonth', '本月', day(2026, 9, 1), now)
  expect('30d', '近30天', day(2026, 8, 23), now)
  expect('7d', '近7天', day(2026, 9, 16), now)
  expect('today', '今天', day(2026, 9, 22), now)
  expect('yesterday', '昨天', day(2026, 9, 21), day(2026, 9, 22))

  // 非法键与 normalizeRange 同一套规则：回落 90d。
  for (const bad of ['nope', '', undefined, null, 42]) {
    const win = rangeWindow(bad, now)
    assert.equal(win.key, '90d', `${String(bad)} 回落 90d`)
    assert.equal(win.start, day(2026, 6, 25))
    assert.equal(win.end, now)
  }

  // 跨年：1 月 5 日的"上月" = 本地 2025-12-01 00:00 ~ 2026-01-01 00:00。
  const lastMonth = rangeWindow('lastMonth', new Date(2026, 0, 5).getTime())
  assert.equal(lastMonth.start, new Date(2025, 11, 1).getTime())
  assert.equal(lastMonth.end, new Date(2026, 0, 1).getTime())
  const startLocal = new Date(lastMonth.start)
  const endLocal = new Date(lastMonth.end)
  assert.deepEqual(
    [startLocal.getFullYear(), startLocal.getMonth() + 1, startLocal.getDate(), startLocal.getHours()],
    [2025, 12, 1, 0],
    '起点是本地 2025-12-01 00:00',
  )
  assert.deepEqual(
    [endLocal.getFullYear(), endLocal.getMonth() + 1, endLocal.getDate(), endLocal.getHours()],
    [2026, 1, 1, 0],
    '终点是本地 2026-01-01 00:00（半开，不含 1 月 1 日）',
  )
})

test('buildSummary：没有 sessionId 时 session 为 null，global 仍然有数', () => {
  const now = Date.UTC(2026, 9, 22)
  const summary = buildSummary({
    records: [record({ at: now - 1000, input: 10, output: 2, cacheRead: 1, messageId: 'm' })],
    sessionId: null,
    now,
  })
  assert.equal(summary.session, null)
  assert.equal(summary.global.requests, 1)
  assert.equal(summary.global.total.total, 13)
  assert.equal(typeof summary.generatedAt, 'string')
  assert.equal(summary.stale, false)

  for (const empty of ['', '   ', undefined, null]) {
    assert.equal(buildSummary({ records: [], sessionId: empty, now }).session, null, `${JSON.stringify(empty)} 应当当"全库"`)
  }
})

test('buildSummary：给 sessionId 时只汇总该会话（别名两种写法互认）', () => {
  const now = Date.UTC(2026, 9, 22)
  const records = [
    record({ at: now - 1000, sessionId: `session-${UUID}`, messageId: 'm-1', input: 10 }),
    record({ at: now - 900, sessionId: `session-${UUID}`, messageId: 'm-2', input: 5 }),
    record({ at: now - 800, sessionId: 'session-other', messageId: 'm-3', input: 90 }),
  ]

  const summary = buildSummary({ records, sessionId: UUID, now })
  assert.equal(summary.session.sessionId, `session-${UUID}`, '返回实际命中的那个 id')
  assert.equal(summary.session.requests, 2)
  assert.equal(summary.session.total.input, 15)
  assert.equal(summary.global.requests, 3, 'global 仍然是全库')
  assert.equal(summary.global.total.input, 105)

  const prefixed = buildSummary({ records, sessionId: `session-${UUID}`, now })
  assert.equal(prefixed.session.requests, 2, '传 session- 前缀也认')

  const missing = buildSummary({ records, sessionId: 'no-such-session', now })
  assert.equal(missing.session.requests, 0)
  assert.equal(missing.session.sessionId, 'no-such-session', '一条都没命中时退回调用方给的 id')
})

test('buildSummary：global 跨会话去重（同 messageId 只算一次）', () => {
  const now = Date.UTC(2026, 9, 22)
  const rows = [
    record({ at: now - 1000, messageId: 'dup', sessionId: 'session-p', input: 10, output: 5, cacheRead: 1 }),
    record({ at: now - 500, messageId: 'dup', sessionId: 'session-c', input: 10, output: 5, cacheRead: 1 }),
    record({ at: now - 400, messageId: 'unique', sessionId: 'session-c', input: 7 }),
  ]

  const summary = buildSummary({ records: rows, now })
  assert.equal(summary.global.requests, 2, '重复的那条只算一次')
  assert.equal(summary.global.total.total, 16 + 7)
  assert.equal(summary.global.sessions, 2, '被去重掉的那条不贡献会话数')
})

test('buildSummary：global.since 取实际最早一条（不是配置窗口起点）', () => {
  const now = Date.UTC(2026, 9, 22)
  const earliest = now - 80 * 24 * 60 * 60 * 1000
  assert.ok(earliest > windowStartMs(3, now), '这条本来就在保留期窗口里')

  const summary = buildSummary({
    records: [record({ at: earliest, messageId: 'm-old', input: 1 }), record({ at: now - 1000, messageId: 'm-new', input: 2 })],
    retentionMonths: 3,
    now,
  })
  assert.equal(summary.global.since, iso(earliest))
  assert.notEqual(summary.global.since, iso(windowStartMs(3, now)), '不是保留期窗口起点')
  assert.equal(summary.notes.retentionMonths, 3)
  assert.equal(summary.notes.grouping, 'provider / model')

  const tooOld = buildSummary({
    records: [
      record({ at: windowStartMs(3, now) - 1, messageId: 'm-ancient' }),
      record({ at: now - 1000, messageId: 'm-new' }),
    ],
    retentionMonths: 3,
    now,
  })
  assert.equal(tooOld.global.requests, 1, '窗口外的一条不参与聚合')
})

test('buildSummary：includeSubagentSessions=false 时 depth > 0 的记录不进全局', () => {
  const now = Date.UTC(2026, 9, 22)
  const rows = [
    record({ at: now - 1000, messageId: 'top', depth: 0, input: 10 }),
    record({ at: now - 900, messageId: 'child', depth: 1, input: 90 }),
  ]

  assert.equal(buildSummary({ records: rows, now }).global.total.input, 100, '默认计入子智能体会话')
  const excluded = buildSummary({ records: rows, now, includeSubagentSessions: false })
  assert.equal(excluded.global.total.input, 10)
  assert.equal(excluded.global.requests, 1)
  assert.equal(excluded.notes.includeSubagentSessions, false)
})

test('buildSummary：range 只过滤 global（7d / 昨天 / 上月 / 非法回落 90d）', () => {
  const now = new Date(2026, 9, 22, 15, 30).getTime()
  const day = (y, m, d, h = 0) => new Date(y, m, d, h).getTime()
  const records = [
    record({ at: day(2026, 9, 22, 10), messageId: 'today', input: 1 }),
    record({ at: day(2026, 9, 21, 10), messageId: 'yesterday', input: 2 }),
    record({ at: day(2026, 9, 10, 10), messageId: 'this-month-early', input: 4 }),
    record({ at: day(2026, 8, 5, 10), messageId: 'last-month', input: 8 }),
    record({ at: day(2026, 7, 20, 10), messageId: 'aug', input: 16 }),
  ]

  const w7 = buildSummary({ records, range: '7d', now })
  assert.equal(w7.range.key, '7d')
  assert.equal(w7.range.label, '近7天')
  assert.equal(w7.global.requests, 2, '7 天窗外（10-10 及更早）不进 global')
  assert.equal(w7.global.total.input, 1 + 2)
  assert.equal(w7.notes.rangeKey, '7d')

  const yesterday = buildSummary({ records, range: 'yesterday', now })
  assert.equal(yesterday.global.requests, 1, '昨天这一档排除今天')
  assert.equal(yesterday.global.total.input, 2)

  const lastMonth = buildSummary({ records, range: 'lastMonth', now })
  assert.equal(lastMonth.global.requests, 1, '上月这一档排除本月')
  assert.equal(lastMonth.global.total.input, 8)

  const today = buildSummary({ records, range: 'today', now })
  assert.equal(today.global.requests, 1)
  assert.equal(today.global.total.input, 1)

  const d30 = buildSummary({ records, range: '30d', now })
  assert.equal(d30.global.requests, 3)

  const d90 = buildSummary({ records, range: '90d', now })
  assert.equal(d90.global.requests, 5)

  const bad = buildSummary({ records, range: 'no-such-range', now })
  assert.equal(bad.range.key, '90d', '非法 range 回落 90d')
  assert.equal(bad.range.label, '近90天')
  assert.equal(bad.global.requests, d90.global.requests, '与 90d 同一口径')

  // range.start / end 是 ISO 字符串。
  assert.equal(typeof w7.range.start, 'string')
  assert.equal(typeof w7.range.end, 'string')
  assert.match(w7.range.start, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.match(w7.range.end, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.equal(w7.range.start, iso(day(2026, 9, 16)), 'start = 本地 10-16 00:00 的 ISO')
  assert.equal(w7.range.end, iso(now))
  assert.equal(yesterday.range.start, iso(day(2026, 9, 21)))
  assert.equal(yesterday.range.end, iso(day(2026, 9, 22)), '昨天到今天 00:00 结束（半开）')
  assert.equal(lastMonth.range.start, iso(day(2026, 8, 1)))
  assert.equal(lastMonth.range.end, iso(day(2026, 9, 1)))
})

test('buildSummary：range 不影响 session（会话那一维只看保留期）', () => {
  const now = new Date(2026, 9, 22, 15, 30).getTime()
  const day = (y, m, d, h = 0) => new Date(y, m, d, h).getTime()
  const sessionId = `session-${UUID}`
  const records = [
    record({ at: day(2026, 9, 22, 10), sessionId, messageId: 's-today', input: 10 }),
    record({ at: day(2026, 9, 18, 10), sessionId, messageId: 's-week-ago', input: 20 }),
    record({ at: day(2026, 9, 2, 10), sessionId, messageId: 's-month-ago', input: 40 }),
  ]

  const narrowed = buildSummary({ records, sessionId: UUID, range: 'today', now })
  assert.equal(narrowed.global.requests, 1, 'global 只留今天那条')
  assert.equal(narrowed.global.total.input, 10)
  assert.equal(narrowed.session.requests, 3, 'session 不受 range 影响')
  assert.equal(narrowed.session.total.input, 70)
  assert.equal(narrowed.range.key, 'today')
})
