/**
 * `src/schedule.js` 的调度判据测试（纯函数部分）。
 *
 * `planScheduledRun` 决定"这一轮到点了没有"，判错的两个方向都有代价：
 * 判早了会在人没准备好时删；判晚了就永远不删。所以四种 reason 逐条断言。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DAY_MS, MAX_CONSECUTIVE_FAILURES, MIN_GAP_MS, planScheduledRun } from '../src/schedule.js'
import { normalizeSettings } from '../src/settings.js'

const NOW = Date.UTC(2026, 10, 26, 12, 0, 0)

const settingsOf = (patch = {}) => normalizeSettings({ retentionTier: '1y', trigger: 'scheduled', ...patch })

test('档位 off → 不跑（默认状态）', () => {
  const plan = planScheduledRun({ settings: settingsOf({ retentionTier: 'off' }), state: {}, now: NOW })
  assert.equal(plan.run, false)
  assert.equal(plan.reason, 'retention-off')
})

test('触发方式 manual → 不跑', () => {
  const plan = planScheduledRun({ settings: settingsOf({ trigger: 'manual' }), state: {}, now: NOW })
  assert.equal(plan.run, false)
  assert.equal(plan.reason, 'manual-only')
})

test('已暂停 → 不跑，且把原因带出来', () => {
  const plan = planScheduledRun({
    settings: settingsOf(),
    state: { paused: true, pausedReason: '连续 3 轮失败' },
    now: NOW,
  })
  assert.equal(plan.run, false)
  assert.match(plan.reason, /paused/)
  assert.match(plan.reason, /连续 3 轮失败/)
})

test('从没跑过 → 不立刻跑（刚打开就删是最容易让人意外的行为）', () => {
  const plan = planScheduledRun({ settings: settingsOf(), state: { lastRunAt: 0 }, now: NOW })
  assert.equal(plan.run, false)
  assert.equal(plan.reason, 'never-run')
  assert.equal(plan.nextDueAt, NOW + MIN_GAP_MS)
})

test('距上次不足一天 → 不跑，并给出下次该跑的时间', () => {
  const lastRunAt = NOW - 2 * 60 * 60 * 1000
  const plan = planScheduledRun({ settings: settingsOf(), state: { lastRunAt }, now: NOW })
  assert.equal(plan.run, false)
  assert.equal(plan.reason, 'not-due')
  assert.equal(plan.nextDueAt, lastRunAt + MIN_GAP_MS)
})

test('正好满一天 → 跑', () => {
  const plan = planScheduledRun({ settings: settingsOf(), state: { lastRunAt: NOW - DAY_MS }, now: NOW })
  assert.equal(plan.run, true)
  assert.equal(plan.reason, 'due')
})

test('超过一天 → 跑（不会因为拖久了就不跑）', () => {
  const plan = planScheduledRun({ settings: settingsOf(), state: { lastRunAt: NOW - 5 * DAY_MS }, now: NOW })
  assert.equal(plan.run, true)
})

test('MIN_GAP_MS 就是一天：频率下限不许被配置绕过', () => {
  assert.equal(MIN_GAP_MS, DAY_MS)
  assert.equal(DAY_MS, 24 * 60 * 60 * 1000)
})

test('MAX_CONSECUTIVE_FAILURES 是 3', () => {
  assert.equal(MAX_CONSECUTIVE_FAILURES, 3)
})

test('坏状态（lastRunAt 是字符串/NaN）按"从没跑过"处理，不炸也不误判', () => {
  for (const bad of [{ lastRunAt: 'abc' }, { lastRunAt: NaN }, { lastRunAt: null }, {}]) {
    const plan = planScheduledRun({ settings: settingsOf(), state: bad, now: NOW })
    assert.equal(plan.run, false, `${JSON.stringify(bad)} 不该触发`)
  }
})

test('never-run 是"上膛"信号：定时器必须把 lastRunAt 记成现在，否则永远不跑', () => {
  // 这是真 bug 的回归测试：`lastRunAt` 一直是 0 时，planScheduledRun 每轮都回 never-run，
  // 定时清理永远不会真的执行。定时器 tick 里必须补写 lastRunAt。
  const plan = planScheduledRun({ settings: settingsOf(), state: { lastRunAt: 0 }, now: NOW })
  assert.equal(plan.reason, 'never-run')
  assert.equal(plan.nextDueAt, NOW + MIN_GAP_MS)

  // 上膛之后（lastRunAt = NOW），一个完整间隔内不跑、到点就跑。
  const armed = planScheduledRun({ settings: settingsOf(), state: { lastRunAt: NOW }, now: NOW })
  assert.equal(armed.run, false)
  assert.equal(armed.reason, 'not-due')

  const due = planScheduledRun({ settings: settingsOf(), state: { lastRunAt: NOW }, now: NOW + MIN_GAP_MS })
  assert.equal(due.run, true)
})
