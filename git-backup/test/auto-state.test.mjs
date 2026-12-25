/**
 * 自动备份的**判据与状态**测试（`src/auto-state.js`）。
 *
 * 全部是纯函数 + 临时沙箱目录：不连远端、不碰真实 `$DSH_HOME`、不起定时器。
 * 定时器那半在 `scheduler.test.mjs`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  MAX_CONSECUTIVE_FAILURES,
  MIN_GAP_MS,
  autoStateFile,
  clearAutoPause,
  describeAuto,
  localDate,
  nextLocalMidnight,
  normalizeAutoState,
  pauseAuto,
  planAutoBackup,
  readAutoState,
  writeAutoState,
} from '../src/auto-state.js'
import { clampIntervalMinutes } from '../src/settings.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-auto-'))

/** 一份"配好了"的设置；用例只改自己关心的字段。 */
const SETTINGS = {
  repoUrl: 'https://gitee.com/a/b.git',
  branch: 'main',
  autoBackup: true,
  autoIntervalMinutes: 60,
  autoDaily: true,
  autoMode: 'rolling',
  autoSkipUnchanged: true,
}

/** 状态基准：没跑过。 */
const STATE = normalizeAutoState({})

test('localDate：用**本地**日期，不是 UTC（跨时区不能在凌晨错位触发）', () => {
  // 本地时间 2026-03-04 00:30 —— 这在 UTC+8 是 2026-03-03T16:30Z，用 UTC 会算成 03-03
  const at = new Date(2026, 2, 4, 0, 30, 0).getTime()
  assert.equal(localDate(at), '2026-03-04')
  assert.equal(new Date(nextLocalMidnight(at)).getDate(), 5)
  assert.equal(new Date(nextLocalMidnight(at)).getHours(), 0)
  // 下一个零点是严格往后推的
  assert.ok(nextLocalMidnight(at) > at)
})

test('时间间隔：按**运行时间**计时（进程重启从零算）', () => {
  const started = Date.UTC(2026, 0, 1, 10, 0, 0)
  // 才跑了 30 分钟 → 不到点
  const early = planAutoBackup({ settings: { ...SETTINGS, autoDaily: false }, state: STATE, now: started + 30 * 60_000, startedAt: started })
  assert.equal(early.run, false)
  assert.equal(early.reason, 'not-due')
  // 跑满 60 分钟 → 到点
  const due = planAutoBackup({ settings: { ...SETTINGS, autoDaily: false }, state: STATE, now: started + 60 * 60_000, startedAt: started })
  assert.equal(due.run, true)
  assert.equal(due.kind, 'interval')

  // ★ 关键的"运行时间内计时"：关机 10 小时之后才启动，**不能**一上来就备
  const longOff = planAutoBackup({ settings: { ...SETTINGS, autoDaily: false }, state: STATE, now: started + 10 * 3600_000, startedAt: started + 10 * 3600_000 })
  assert.equal(longOff.run, false, '刚启动就备份是错的：计时是从本进程启动开始的')
  assert.equal(longOff.nextDueAt, started + 11 * 3600_000, '下次到点 = 启动后满一个间隔')
})

test('间隔跑到过一次之后，计时基准往后推一整轮', () => {
  const started = Date.UTC(2026, 0, 1, 10, 0, 0)
  const ran = normalizeAutoState({ ...STATE, lastIntervalAt: started + 60 * 60_000, lastRunAt: started + 60 * 60_000, lastDailyDate: '2026-01-01' })
  // 又过了 10 分钟：还不到下一轮（60 分钟）
  const again = planAutoBackup({ settings: { ...SETTINGS, autoDaily: false }, state: ran, now: started + 70 * 60_000, startedAt: started })
  assert.equal(again.run, false)
  assert.equal(again.nextDueAt, started + 120 * 60_000)
})

test('每日一次：本地日期变了就补一次（哪怕一天开好几次、每次都不够一个间隔）', () => {
  const started = Date.UTC(2026, 0, 1, 9, 0, 0)
  const ranToday = normalizeAutoState({ ...STATE, lastDailyDate: '2026-01-01', lastRunAt: started, lastIntervalAt: started })
  // 同一天、间隔也没到 → 不跑
  const sameDay = planAutoBackup({ settings: SETTINGS, state: ranToday, now: started + 60_000, startedAt: started })
  assert.equal(sameDay.run, false)

  // 第二天（本地日期变了）→ 跑，而且是 daily 而不是 interval
  const nextDay = new Date(2026, 0, 2, 8, 0, 0).getTime()
  const flipped = planAutoBackup({ settings: SETTINGS, state: ranToday, now: nextDay, startedAt: nextDay - 60_000 })
  assert.equal(flipped.run, true)
  assert.equal(flipped.kind, 'daily', '日期变了优先按"每日一次"记（间隔此时还远没到）')

  // 每日关掉、间隔也没到 → 什么都不做
  const dailyOff = planAutoBackup({ settings: { ...SETTINGS, autoDaily: false }, state: ranToday, now: nextDay, startedAt: nextDay - 60_000 })
  assert.equal(dailyOff.run, false)
})

test('两条触发都关掉 / 没配仓库 / 忙碌 / 暂停：都明确说"为什么不跑"', () => {
  const now = Date.UTC(2026, 0, 2, 10, 0, 0)
  const due = { ...STATE, lastDailyDate: '2026-01-01' }
  const cases = [
    [{ ...SETTINGS, autoBackup: false }, due, { running: false }, 'disabled'],
    [{ ...SETTINGS, repoUrl: '', branch: '' }, due, { running: false }, 'not-configured'],
    [{ ...SETTINGS, autoIntervalMinutes: 0, autoDaily: false }, due, { running: false }, 'no-trigger'],
    [SETTINGS, { ...due, paused: true, pausedReason: '仓库连不上' }, { running: false }, 'paused'],
    [SETTINGS, due, { running: true }, 'busy'],
  ]
  for (const [settings, state, extra, reason] of cases) {
    const plan = planAutoBackup({ settings, state, now, startedAt: now - 7200_000, ...extra })
    assert.equal(plan.run, false, `${reason} 时不该跑`)
    assert.equal(plan.reason, reason)
  }
  // 暂停的理由要能原样读出来给界面显示
  const paused = normalizeAutoState({ ...due, paused: true, pausedReason: '仓库连不上' })
  assert.equal(describeAuto({ dshHome: 'X', settings: SETTINGS, state: paused, now, startedAt: now }).pausedReason, '仓库连不上')
})

test('最短间隔：连推两次之间至少 10 分钟（防"每日"与"间隔"撞在一起）', () => {
  const now = Date.UTC(2026, 0, 2, 10, 0, 0)
  // 刚刚才跑过一次（2 分钟前），这次即使到点了也不许再跑
  const justRan = normalizeAutoState({ ...STATE, lastDailyDate: '2026-01-01', lastRunAt: now - 2 * 60_000, lastIntervalAt: now - 2 * 60_000 })
  const blocked = planAutoBackup({ settings: SETTINGS, state: justRan, now, startedAt: now - 9999_000 })
  assert.equal(blocked.run, false)
  assert.equal(blocked.reason, 'min-gap')
  assert.equal(blocked.dueAt, now - 2 * 60_000 + MIN_GAP_MS, '要说出"什么时候才允许跑"')

  // 时钟回拨（上次跑过的时间戳落在未来）不该把自动备份永久锁死
  const skewed = normalizeAutoState({ ...STATE, lastRunAt: now + 3600_000, lastDailyDate: '2026-01-01' })
  assert.equal(planAutoBackup({ settings: SETTINGS, state: skewed, now, startedAt: now - 9999_000 }).reason, 'daily-due')
})

test('状态文件：写读往返、坏文件兜底、不认识的字段清掉', async () => {
  const home = await makeTmp()
  try {
    assert.equal((await readAutoState(home)).runs, 0, '没写过就是初始状态')

    await writeAutoState(home, { lastRunAt: 1000, lastIntervalAt: 1000, lastDailyDate: '2026-01-02', lastKind: 'daily', lastResult: 'ok', lastMessage: '写入 3 个文件', runs: 2, skips: 1 })
    const read = await readAutoState(home)
    assert.equal(read.lastKind, 'daily')
    assert.equal(read.lastResult, 'ok')
    assert.equal(read.runs, 2)
    assert.equal(read.lastDailyDate, '2026-01-02')

    // 合并写：不提到的字段不能被清掉
    await writeAutoState(home, { runs: 3 })
    assert.equal((await readAutoState(home)).lastMessage, '写入 3 个文件')
    assert.equal((await readAutoState(home)).runs, 3)

    // 坏 JSON：当成"没跑过"，绝不抛（状态文件不能把自动备份整个挡下来）
    await writeFile(autoStateFile(home), '{ 这不是 JSON', 'utf8')
    assert.deepEqual(await readAutoState(home), normalizeAutoState({}))

    // 类型不对/越界的值一律归位
    await writeFile(autoStateFile(home), JSON.stringify({
      lastRunAt: 'x', lastDailyDate: '2026/01/02', lastResult: '什么鬼', consecutiveFailures: -5, paused: 'yes', runs: 1.7,
    }), 'utf8')
    const fixed = await readAutoState(home)
    assert.equal(fixed.lastRunAt, 0)
    assert.equal(fixed.lastDailyDate, '', '不合法的日期要丢掉（否则永远不等于今天 → 每次都触发）')
    assert.equal(fixed.lastResult, null)
    assert.equal(fixed.consecutiveFailures, 0)
    assert.equal(fixed.paused, false, '只有真正的 true 才算暂停')
    assert.equal(fixed.runs, 1)

    // 落盘里**不许有令牌**这类东西（这份文件与 settings.json 同处插件目录）
    const text = await readFile(autoStateFile(home), 'utf8')
    assert.ok(!/token|password|secret/i.test(text))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('解除暂停：清失败计数、清最短间隔的门，但**不**动间隔计时', async () => {
  const home = await makeTmp()
  try {
    await writeAutoState(home, { paused: true, pausedReason: '连错 3 次', consecutiveFailures: MAX_CONSECUTIVE_FAILURES, lastRunAt: 5000, lastIntervalAt: 4000 })
    const cleared = await clearAutoPause(home, 6000)
    assert.equal(cleared.paused, false)
    assert.equal(cleared.pausedReason, null)
    assert.equal(cleared.consecutiveFailures, 0)
    assert.equal(cleared.lastRunAt, 0, '清零才不会被"最短间隔"白挡 10 分钟')
    assert.equal(cleared.lastIntervalAt, 4000, '间隔计时归它自己算，不该因为人点了一下就提前')

    await pauseAuto(home, '先别推了', 7000)
    assert.equal((await readAutoState(home)).paused, true)
    assert.equal((await readAutoState(home)).pausedReason, '先别推了')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('describeAuto：给界面/工具的形状完整（没有 undefined，能直接进 JSON）', () => {
  const now = Date.UTC(2026, 0, 2, 10, 0, 0)
  const auto = describeAuto({ dshHome: 'X', settings: SETTINGS, state: normalizeAutoState({ lastDailyDate: '2026-01-01' }), now, startedAt: now - 7200_000 })
  assert.equal(auto.enabled, true)
  assert.equal(auto.intervalMinutes, 60)
  assert.equal(auto.reason, 'daily', '日期变了 → 现在就该跑')
  assert.equal(auto.due, true)
  assert.deepEqual(Object.entries(auto).filter(([, value]) => value === undefined), [], '不许出现 undefined')
  assert.ok(auto.stateFile.endsWith(path.join('git-backup', 'auto-state.json')), '状态文件必须在 <DSH_HOME>/git-backup/ 下（不落工作区）')
  assert.equal(auto.minGapMinutes, 10)
  assert.equal(auto.maxConsecutiveFailures, MAX_CONSECUTIVE_FAILURES)
  // JSON 往返不丢东西
  assert.deepEqual(JSON.parse(JSON.stringify(auto)), auto)
})
