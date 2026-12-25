/**
 * delegate 的长活 / 并行度 / 写锁 / 懒建 / 解释段静态化测试。
 *
 * 从 delegate.test.mjs 拆出来的一整块：判"长活"的两条口径（时长、次数）、
 * 并行度下限、长活时的写锁、懒建（没收到 turn/start 也能判）、
 * 以及解释段（system prompt 那一段）必须逐字节恒定的回归。
 * helper 按仓库约定各自复制一份，测试文件之间不共享代码。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createPolicy, normalizeSettings, noticeTextFor } from '../index.js'
import { formatDuration } from '../src/policy.js'

function silentLogger() {
  const lines = []
  return { lines, warn: (l) => lines.push(l), info: (l) => lines.push(l) }
}

function policyWith({ files = 10, settings = normalizeSettings(), now, level = 'speed' } = {}) {
  const probe = () => ({ files, truncated: false, known: true })
  const policy = createPolicy({ settings, probe, logger: silentLogger(), now, modes: { level: () => level } })
  return { policy, settings }
}

// ───────────────────────── 长活判据（时长 / 次数） ─────────────────────────

test('长活（时长）：跑够 longRunMs 后第一次 read 被拒，理由带时长', () => {
  let clock = 0
  const settings = normalizeSettings({ longRunMs: 60000, longCalls: 0 })
  const { policy } = policyWith({ files: 12, settings, now: () => clock })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })

  clock = 30000
  assert.equal(policy.decide('s', { name: 'read' }), undefined, '没到点不许打扰')
  clock = 61000
  const denied = policy.decide('s', { name: 'read' })
  assert.equal(typeof denied, 'string')
  assert.match(denied, /分/)
  assert.match(denied, /subagent/)
  assert.equal(policy.decide('s', { name: 'read' }), undefined, '同一条理由只拒一次')
})

test('长活（次数）：工作区只有 3 个文件，调用 24 次后也会触发', () => {
  const settings = normalizeSettings({ longRunMs: 0, longCalls: 24 })
  const { policy } = policyWith({ files: 3, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })
  for (let i = 0; i < 23; i += 1) assert.equal(policy.decide('s', { name: 'pwsh' }), undefined)
  const denied = policy.decide('s', { name: 'read' })
  assert.equal(typeof denied, 'string')
  assert.match(denied, /次工具调用/)
})

test('小活短时：18 次连读全放行、解释段仍是静态文案（回归）', () => {
  const { policy, settings } = policyWith({ files: 5 })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })
  for (let i = 0; i < 18; i += 1) assert.equal(policy.decide('s', { name: 'read' }), undefined)
  assert.equal(policy.noticeText('s'), noticeTextFor(settings, 'speed'))
})

// ───────────────────────── 并行度下限 ─────────────────────────

test('并行度：派够 3 个之后读不再被拒', () => {
  const settings = normalizeSettings({ minSubagents: 3, minBatchDenials: 1, readBudget: 99 })
  const { policy } = policyWith({ files: 800, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })
  for (let i = 0; i < 3; i += 1) policy.decide('s', { name: 'subagent' })
  for (let i = 0; i < 10; i += 1) assert.equal(policy.decide('s', { name: 'read' }), undefined)
})

test('并行度：一次 workflow 视为批量达标', () => {
  const settings = normalizeSettings({ minSubagents: 3, readBudget: 99 })
  const { policy } = policyWith({ files: 800, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })
  assert.equal(policy.decide('s', { name: 'workflow' }), undefined)
  for (let i = 0; i < 5; i += 1) assert.equal(policy.decide('s', { name: 'read' }), undefined)
})

test('并行度：minBatchDenials=0 时只提示不硬拒', () => {
  const settings = normalizeSettings({ minSubagents: 3, minBatchDenials: 0, readBudget: 99 })
  const { policy } = policyWith({ files: 800, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })
  policy.decide('s', { name: 'subagent' })
  assert.equal(policy.decide('s', { name: 'read' }), undefined)
})

// ───────────────────────── 写锁 ─────────────────────────

test('长活默认禁改文件；writeLockOnLong=false 时放行', () => {
  const on = normalizeSettings({ longRunMs: 0, longCalls: 2, writeLockOnLong: true })
  const a = policyWith({ files: 5, settings: on }).policy
  a.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })
  a.decide('s', { name: 'pwsh' })
  a.decide('s', { name: 'pwsh' })
  assert.equal(typeof a.decide('s', { name: 'edit' }), 'string')

  const off = normalizeSettings({ longRunMs: 0, longCalls: 2, writeLockOnLong: false })
  const b = policyWith({ files: 5, settings: off }).policy
  b.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })
  b.decide('s', { name: 'pwsh' })
  b.decide('s', { name: 'pwsh' })
  assert.equal(b.decide('s', { name: 'edit' }), undefined)
})

test('长活也受 maxDenials 兜底：拒够次数后必须放行', () => {
  const settings = normalizeSettings({ longRunMs: 0, longCalls: 1, maxDenials: 1 })
  const { policy } = policyWith({ files: 5, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })
  assert.equal(policy.decide('s', { name: 'pwsh' }), undefined)
  assert.equal(typeof policy.decide('s', { name: 'read' }), 'string', '第一次拒')
  assert.equal(policy.decide('s', { name: 'read' }), undefined, 'denials 用尽必须放行')
})

// ───────────────────────── 重置 / 解释段 / 懒建 / 格式化 ─────────────────────────

test('新一轮重置：dispatched / calls / long 全部归零', () => {
  const settings = normalizeSettings({ longRunMs: 0, longCalls: 5, readBudget: 99 })
  const { policy } = policyWith({ files: 800, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })
  policy.decide('s', { name: 'subagent' })
  for (let i = 0; i < 10; i += 1) policy.decide('s', { name: 'pwsh' })
  assert.equal(policy.stateOf('s').dispatched, 1)
  assert.equal(policy.stateOf('s').long, true)

  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 2 })
  const state = policy.stateOf('s')
  assert.equal(state.dispatched, 0)
  assert.equal(state.calls, 0)
  assert.equal(state.long, false)
})

test('解释段：长活时正文不变；具体数字只在拒绝理由里', () => {
  let clock = 0
  const settings = normalizeSettings({ longRunMs: 60000, longCalls: 0 })
  const { policy } = policyWith({ files: 12, settings, now: () => clock })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })
  clock = 83000
  // 长活到点、一次没派：第一次 read 被拒，理由里照旧带时长与文件数（tool result，不进前缀）。
  const reason = policy.decide('s', { name: 'read' })
  assert.equal(typeof reason, 'string')
  assert.match(reason, /1 分 23 秒/)
  assert.match(reason, /12\*\* 个文件/)

  // 解释段本身逐字节不变，不许出现本轮时长（出现即前缀缓存失效）。
  const text = policy.noticeText('s')
  assert.equal(text, noticeTextFor(settings, 'speed'))
  assert.doesNotMatch(text, /1 分 23 秒/)
  assert.match(text, /≥2/)
  assert.match(text, /subagent/)
})

test('懒建：没收到 turn/start 也能判（hint.cwd 探规模）', () => {
  const settings = normalizeSettings({ readBudget: 1, maxDenials: 5 })
  const { policy } = policyWith({ files: 800, settings })
  assert.equal(policy.decide('lazy', { name: 'read' }, { cwd: 'C:\\big' }), undefined)
  assert.equal(typeof policy.decide('lazy', { name: 'read' }, { cwd: 'C:\\big' }), 'string')
})

test('formatDuration：秒与分钟', () => {
  assert.equal(formatDuration(48000), '48 秒')
  assert.equal(formatDuration(133000), '2 分 13 秒')
  assert.equal(formatDuration(-5), '0 秒')
})

// ───────────────────────── 0.2.1：三处缺陷的回归 ─────────────────────────

test('写锁有出口：maxWriteDenials 到顶后放行，且不占用读的 denials 额度', () => {
  const settings = normalizeSettings({ maxWriteDenials: 2 })
  const { policy } = policyWith({ files: 800, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })

  assert.equal(typeof policy.decide('s', { name: 'edit' }), 'string', '第 1 次写被拒')
  assert.equal(typeof policy.decide('s', { name: 'write' }), 'string', '第 2 次写被拒')
  assert.equal(policy.decide('s', { name: 'edit' }), undefined, '到顶必须放行（大工程里不能被永久锁死）')
  assert.equal(policy.decide('s', { name: 'edit' }), undefined, '之后也都放行')
  assert.equal(policy.stateOf('s').denials, 0, '写锁不占用读的额度')
  assert.equal(policy.stateOf('s').writeDenials, 2)
})

test('读预算只拒一次：之后每一次读都放行（不会次次拒）', () => {
  const settings = normalizeSettings({ readBudget: 1, maxDenials: 5 })
  const { policy } = policyWith({ files: 800, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })

  const results = []
  for (let i = 0; i < 6; i += 1) results.push(policy.decide('s', { name: 'read' }))
  assert.equal(results.filter((x) => typeof x === 'string').length, 1, '6 次读里只有 1 次被拒')
  assert.equal(results[0], undefined, '预算内放行')
  assert.equal(typeof results[1], 'string', '超预算那一次被拒')
  for (const later of results.slice(2)) assert.equal(later, undefined, '之后全放行')
  assert.equal(policy.stateOf('s').denials, 1, '只记一次拒绝')
})

test('额度没被预算吃光：并行度那条仍能说话（③ 不再永远沉默）', () => {
  const settings = normalizeSettings({
    readBudget: 1, maxDenials: 5, longCalls: 3, longRunMs: 0, minSubagents: 3, minBatchDenials: 1,
  })
  const { policy } = policyWith({ files: 800, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })

  assert.equal(policy.decide('s', { name: 'read' }), undefined, '预算内放行')
  assert.equal(typeof policy.decide('s', { name: 'read' }), 'string', '超预算拒一次（预算标志用掉）')
  assert.equal(policy.decide('s', { name: 'pwsh' }), undefined, '第 3 次调用 → 判为长活')
  assert.equal(policy.decide('s', { name: 'subagent' }), undefined, '派活本身永远放行')

  const denied = policy.decide('s', { name: 'read' })
  assert.equal(typeof denied, 'string', '额度还在：并行度不足仍应拒一次')
  assert.match(denied, /已经派了/, '拒的理由必须来自并行度那条')
})

test('懒建空闲即开新轮：超过 lazyTurnGapMs 后 denials / long 归零', () => {
  let clock = 0
  const settings = normalizeSettings({ lazyTurnGapMs: 60000, longRunMs: 0, longCalls: 2, readBudget: 99 })
  const { policy } = policyWith({ files: 5, settings, now: () => clock })

  // 不调 beginTurn：走懒建
  assert.equal(policy.decide('lazy', { name: 'pwsh' }, { cwd: 'C:\\small' }), undefined)
  clock = 1000
  assert.equal(policy.decide('lazy', { name: 'pwsh' }, { cwd: 'C:\\small' }), undefined, '第 2 次调用判为长活')
  assert.equal(typeof policy.decide('lazy', { name: 'read' }, { cwd: 'C:\\small' }), 'string', '长活拒一次')
  assert.equal(policy.stateOf('lazy').denials, 1)
  assert.equal(policy.stateOf('lazy').long, true)

  clock = 1000 + 61000 // 空闲 61 秒 ≥ 60 秒阈值
  assert.equal(policy.decide('lazy', { name: 'read' }, { cwd: 'C:\\small' }), undefined, '新的一轮：不再拒')
  const after = policy.stateOf('lazy')
  assert.equal(after.denials, 0, 'denials 必须归零（否则拒够次数后终身放行）')
  assert.equal(after.long, false, 'long 必须归零（否则永久禁写）')
})

test('懒建不报假时长：开新轮后耗时从零算（看拒绝理由里的数字）', () => {
  let clock = 0
  // 默认 lazyTurnGapMs = 600000；用次数判长活，让"新轮起点"直接在拒绝理由的时长里露出来。
  const settings = normalizeSettings({ longCalls: 2, longRunMs: 0 })
  const { policy } = policyWith({ files: 800, settings, now: () => clock })

  assert.equal(policy.decide('lazy', { name: 'pwsh' }, { cwd: 'C:\\big' }), undefined, '懒建：第 1 次调用')
  clock = 600000
  assert.equal(policy.decide('lazy', { name: 'pwsh' }, { cwd: 'C:\\big' }), undefined, '空闲正好到点：开新轮')

  clock = 660000 // 新轮里又跑了 1 分钟 → 第 2 次调用判为长活
  const reason = policy.decide('lazy', { name: 'read' }, { cwd: 'C:\\big' })
  assert.equal(typeof reason, 'string', '长活第一次读被拒')
  assert.doesNotMatch(reason, /1[0-9]{2,} 分/, '不该出现三位数分钟（假时长）')
  assert.match(reason, /\*\*1 分 0 秒\*\*/, '耗时必须从新轮起点算')
  // 解释段（system prompt）里没有时长，所以不会被"假时长"污染。
  assert.equal(policy.noticeText('lazy'), noticeTextFor(settings, 'speed'))
})

test('always 也不是完全不限读：长活到点仍拒一次读', () => {
  const settings = normalizeSettings({ mode: 'always', longCalls: 2, longRunMs: 0 })
  const { policy } = policyWith({ files: 5, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })

  assert.equal(policy.decide('s', { name: 'pwsh' }), undefined)
  assert.equal(policy.decide('s', { name: 'pwsh' }), undefined, '第 2 次调用判为长活')
  const denied = policy.decide('s', { name: 'read' })
  assert.equal(typeof denied, 'string', 'always + 长活：第一次读要被拒')
  assert.match(denied, /次工具调用/)
  assert.equal(policy.decide('s', { name: 'read' }), undefined, '同一条理由只拒一次')
})
