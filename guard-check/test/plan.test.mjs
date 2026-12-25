// plan.js 的判据测试：纯函数，喂固定时间就能断言，不等定时器。
import assert from 'node:assert/strict'
import test from 'node:test'

import { planRun, localDateKey, isoWeekKey, afterFailure, afterSuccess, MAX_FAILURES } from '../src/plan.js'

const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h, 0, 0)

test('本地日期与 ISO 周键', () => {
  assert.equal(localDateKey(at(2026, 11, 2)), '2026-11-02')
  assert.equal(isoWeekKey(at(2026, 11, 2)), '2026-W45')
  // 跨年边界：2026-01-01 属于 2026-W01
  assert.equal(isoWeekKey(at(2026, 1, 1)), '2026-W01')
})

test('off 永远不跑；paused 也不跑', () => {
  assert.equal(planRun({ settings: { mode: 'off' }, state: {}, now: at(2026, 11, 2) }).due, false)
  const paused = planRun({ settings: { mode: 'boot' }, state: { paused: true, pausedReason: '连续失败 3 次' }, now: at(2026, 11, 2) })
  assert.equal(paused.due, false)
  assert.match(paused.reason, /暂停/)
})

test('boot：一天只跑一次，重启后靠盘上状态不重复', () => {
  const now = at(2026, 11, 2)
  const first = planRun({ settings: { mode: 'boot' }, state: {}, now })
  assert.equal(first.due, true)
  assert.equal(first.key, 'boot:2026-11-02')
  const second = planRun({ settings: { mode: 'boot' }, state: { lastKey: first.key }, now })
  assert.equal(second.due, false)
  // 第二天又是新的
  assert.equal(planRun({ settings: { mode: 'boot' }, state: { lastKey: first.key }, now: at(2026, 11, 3) }).due, true)
})

test('daily：没到点不跑，到点跑，跑过就不重复', () => {
  const settings = { mode: 'daily', hour: 9 }
  assert.equal(planRun({ settings, state: {}, now: at(2026, 11, 2, 8) }).due, false)
  const due = planRun({ settings, state: {}, now: at(2026, 11, 2, 9) })
  assert.equal(due.due, true)
  assert.equal(due.key, 'day:2026-11-02')
  assert.equal(planRun({ settings, state: { lastKey: due.key }, now: at(2026, 11, 2, 20) }).due, false)
})

test('weekly：只在指定星期几、到点后才跑，一周一次', () => {
  const settings = { mode: 'weekly', hour: 9, weekday: 1 }
  // 2026-11-02 是周一
  const due = planRun({ settings, state: {}, now: at(2026, 11, 2, 10) })
  assert.equal(due.due, true)
  assert.equal(due.key, 'week:2026-W45')
  // 同一周再问：不跑
  assert.equal(planRun({ settings, state: { lastKey: due.key }, now: at(2026, 11, 4, 10) }).due, false)
  // 周二（不是指定日）：不跑
  assert.equal(planRun({ settings, state: {}, now: at(2026, 11, 3, 10) }).due, false)
})

test('失败累计到上限就暂停，成功后清空', () => {
  let state = {}
  for (let i = 0; i < MAX_FAILURES; i += 1) {
    state = afterFailure({ state, error: 'boom', now: at(2026, 11, 2) })
  }
  assert.equal(state.consecutiveFailures, MAX_FAILURES)
  assert.equal(state.paused, true)

  const ok = afterSuccess({ state, key: 'day:2026-11-02', now: at(2026, 11, 2), sessionId: 's1' })
  assert.equal(ok.paused, false)
  assert.equal(ok.consecutiveFailures, 0)
  assert.equal(ok.lastSessionId, 's1')
  assert.equal(ok.lastKey, 'day:2026-11-02')
})

// runner.js 里那个拼 prompt 的纯函数：曾经把整个 { ok, text } 对象插进模板，
// 于是每个自检会话收到的都是字面量 "[object Object]"（2026-11-12 真机会话里看到的）。
test('summaryPrompt 用 report.text，绝不把对象插成 [object Object]', async () => {
  const { summaryPrompt } = await import('../src/runner.js')
  const prompt = summaryPrompt({ ok: true, text: '第三方插件：13 个，2 个有变化' })
  assert.match(prompt, /第三方插件：13 个，2 个有变化/)
  assert.doesNotMatch(prompt, /\[object Object\]/)
  assert.match(prompt, /不要调用任何工具/)
  // 字符串也认（方便直接测）
  assert.match(summaryPrompt('纯文本'), /纯文本/)
})

test('setting：skipPackages 归一化只留非空字符串', async () => {
  const { normalizeSettings } = await import('../src/settings.js')
  assert.deepEqual(normalizeSettings({}).skipPackages, [])
  assert.deepEqual(normalizeSettings({ disk: { skipPackages: [' dsh-bash-native ', '', 3, null] } }).skipPackages, ['dsh-bash-native'])
  assert.deepEqual(normalizeSettings({ disk: { skipPackages: 'nope' } }).skipPackages, [])
})

test('setting：allowedHosts 只留合法形状的包 → 域名数组', async () => {
  const { normalizeSettings } = await import('../src/settings.js')
  assert.deepEqual(normalizeSettings({}).allowedHosts, {})
  const normalized = normalizeSettings({
    disk: { allowedHosts: { pkg: ['A.example', '', 3], bad: 'nope', empty: [], ok2: ['b.example'] } },
  }).allowedHosts
  assert.deepEqual(normalized, { pkg: ['a.example'], ok2: ['b.example'] })
})
