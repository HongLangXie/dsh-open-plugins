/**
 * 自动备份的**定时器与执行**测试（`src/scheduler.js`）。
 *
 * 用假 ctx（`effect` 真的把 disposer 存下来，所以"可逆"这条测得到）+ 假 push，
 * 跑在临时沙箱目录上：**不连远端、不碰真实 DSH_HOME**。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MAX_CONSECUTIVE_FAILURES, MIN_GAP_MS, readAutoState } from '../src/auto-state.js'
import { createAutoBackupRunner, startAutoBackup } from '../src/scheduler.js'
import { writeSettings } from '../src/settings.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-sched-'))

/**
 * 等一个条件成立（有界，最多 2 秒）。
 *
 * "第一次 tick 已经走到 push"是异步副作用，**不能用固定 sleep 赌**：机器一忙，30ms 里
 * 还没走到那一行，断言就假红（2026-11-10 实测：全量并行跑时偶发，单跑必绿）。
 * 等条件本身；超时说明它真的没发生，那时红才是真红。
 */
async function waitUntil(condition, message, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() >= deadline) throw new Error(`等超时（${timeoutMs}ms）：${message}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** 配上仓库 + 触发条件（间隔 5 分钟、每日关，方便断言"间隔"这一路）。 */
async function configure(home, patch = {}) {
  return writeSettings(home, {
    repoUrl: 'https://gitee.com/a/b.git',
    branch: 'main',
    autoBackup: true,
    autoIntervalMinutes: 5,
    autoDaily: false,
    ...patch,
  })
}

/** 假 push：记账，返回可编排的结果。 */
function makePush(results = []) {
  const calls = []
  const push = async (ctx, options) => {
    calls.push(options)
    const next = results.length ? results.shift() : { ok: true, value: { written: 3, deleted: [], commits: 2 } }
    return next
  }
  return { calls, push }
}

/** 假 ctx：`effect` 存下 disposer（真能撤销），`logger` 记账 —— 与真宿主同款的 inject 规则见 panel-contract 测试。 */
function makeCtx() {
  const effects = []
  const logs = []
  return {
    effects,
    logs,
    logger: { info: (line) => logs.push(line), warn: (line) => logs.push(line) },
    effect(fn, label) {
      if (typeof fn !== 'function') throw new Error('effect 需要一个函数')
      const dispose = fn()
      effects.push({ label, dispose })
      return dispose
    },
  }
}

test('到点就跑一次：走的是和手动按钮同一条路（rolling + 内容判重），并记账', async () => {
  const home = await makeTmp()
  try {
    await configure(home)
    const base = Date.UTC(2026, 0, 1, 10, 0, 0)
    const { calls, push } = makePush()
    const runner = createAutoBackupRunner({
      ctx: {}, dshHome: home, push, now: () => base + 6 * 60_000, startedAt: base,
      log: () => {},
    })

    const result = await runner.tick()
    assert.equal(result.ran, true)
    assert.equal(result.kind, 'interval')
    assert.equal(calls.length, 1, '应当真的备份了一次')
    assert.equal(calls[0].mode, 'rolling', '自动备份默认覆盖式（远端提交数不涨）')
    assert.equal(calls[0].skipIfUnchanged, true)
    assert.match(calls[0].message, /自动备份（每 5 分钟）/)

    const state = await readAutoState(home)
    assert.equal(state.runs, 1)
    assert.equal(state.lastResult, 'ok')
    assert.equal(state.lastKind, 'interval')
    assert.equal(state.consecutiveFailures, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('不重入 + 最短间隔：紧接着再检查一次不会又推一次', async () => {
  const home = await makeTmp()
  try {
    await configure(home)
    const base = Date.UTC(2026, 0, 1, 10, 0, 0)
    const { calls, push } = makePush()
    let now = base + 6 * 60_000
    const runner = createAutoBackupRunner({ ctx: {}, dshHome: home, push, now: () => now, startedAt: base })

    await runner.tick()
    assert.equal(calls.length, 1)
    // 一分钟后再看：虽然还是"运行满 5 分钟"的状态，但最短间隔（10 分钟）挡着
    now += 60_000
    const again = await runner.tick()
    assert.equal(again.ran, false)
    assert.equal(again.reason, 'min-gap')
    assert.equal(calls.length, 1, '不许连推')

    // 但不重入是真的：备份还在跑时，第二次检查直接说 busy（先让最短间隔过去，否则先撞上的是它）
    now += MIN_GAP_MS + 60_000
    let release
    const slow = createAutoBackupRunner({
      ctx: {}, dshHome: home, now: () => now, startedAt: base,
      push: () => new Promise((resolve) => { release = () => resolve({ ok: true, value: { written: 0, deleted: [] } }) }),
    })
    const first = slow.tick()
    // 让第一次检查真的走到 push（它进门时就把标志立上了，这一点是并发安全的关键）
    await waitUntil(() => typeof release === 'function', '第一次检查应当已经进入 push')
    assert.equal(typeof release, 'function', '第一次检查应当已经进入 push')
    const second = await slow.tick()
    assert.equal(second.reason, 'busy')
    release()
    await first
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('失败不重试、连错 3 次自己暂停并写明原因（有界：不许无声地一直推）', async () => {
  const home = await makeTmp()
  try {
    await configure(home)
    const base = Date.UTC(2026, 0, 1, 10, 0, 0)
    const failure = { ok: false, error: { code: 'repo-unreachable', message: '仓库连不上（地址或令牌不对？）' } }
    const { calls, push } = makePush([failure, failure, failure])
    let now = base + 6 * 60_000
    const runner = createAutoBackupRunner({ ctx: {}, dshHome: home, push, now: () => now, startedAt: base })

    for (let round = 1; round <= MAX_CONSECUTIVE_FAILURES; round += 1) {
      const result = await runner.tick()
      assert.equal(result.result, 'failed')
      const state = await readAutoState(home)
      assert.equal(state.consecutiveFailures, round)
      assert.equal(state.paused, round >= MAX_CONSECUTIVE_FAILURES)
      assert.equal(calls.length, round)
      now += MIN_GAP_MS + 1000   // 让"最短间隔"过去，下一轮才轮得到
    }

    const state = await readAutoState(home)
    assert.equal(state.paused, true)
    assert.match(state.pausedReason, /仓库连不上/, '暂停原因必须写清楚（不然人不知道怎么办）')
    // 暂停之后再怎么到点都不动手
    now += 10 * 60_000
    const stopped = await runner.tick()
    assert.equal(stopped.ran, false)
    assert.equal(stopped.reason, 'paused')
    assert.equal(calls.length, MAX_CONSECUTIVE_FAILURES)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('push 抛异常也算失败（不静默），内容没变则记"跳过"而不是"成功"', async () => {
  const home = await makeTmp()
  try {
    await configure(home)
    const base = Date.UTC(2026, 0, 1, 10, 0, 0)
    let now = base + 6 * 60_000

    const throwing = createAutoBackupRunner({
      ctx: {}, dshHome: home, now: () => now, startedAt: base,
      push: async () => { throw new Error('git 爆炸了') },
    })
    const failed = await throwing.tick()
    assert.equal(failed.result, 'failed')
    assert.match((await readAutoState(home)).lastMessage, /git 爆炸了/)

    // 换成"内容没变"的结果：要记 skipped，而且**也算这一天有着落了**
    await writeSettings(home, { autoDaily: true })
    now += MIN_GAP_MS + 1000
    const skipping = createAutoBackupRunner({
      ctx: {}, dshHome: home, now: () => now, startedAt: base,
      push: async () => ({ ok: true, value: { skipped: 'unchanged', written: 0, deleted: [], commits: 2 } }),
    })
    const skipped = await skipping.tick()
    assert.equal(skipped.result, 'skipped')
    const state = await readAutoState(home)
    assert.equal(state.skips, 1)
    assert.equal(state.runs, 0, '跳过不算跑过一次备份')
    assert.equal(state.consecutiveFailures, 0, '跳过要清掉失败计数（上一次是网络抖动之类）')
    assert.ok(state.lastDailyDate, '跳过也要记"今天已经有着落"，否则每 10 分钟来一次')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('未配置 / 关掉开关 / 暂停：一次 push 都不发，并说清原因', async () => {
  const home = await makeTmp()
  try {
    const base = Date.UTC(2026, 0, 1, 10, 0, 0)
    const { calls, push } = makePush()
    const runner = createAutoBackupRunner({ ctx: {}, dshHome: home, push, now: () => base + 10 * 3600_000, startedAt: base })

    assert.equal((await runner.tick()).reason, 'not-configured', '还没配仓库时不该动手')
    await configure(home, { autoBackup: false })
    assert.equal((await runner.tick()).reason, 'disabled')
    await configure(home, { autoBackup: true })
    await writeSettings(home, { autoIntervalMinutes: 0 })
    assert.equal((await runner.tick()).reason, 'no-trigger')
    assert.equal(calls.length, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('调度器一进程一份：同一个 DSH_HOME 重复启动只留一个，且可被 ctx.effect 撤销', async () => {
  const home = await makeTmp()
  try {
    await configure(home)
    const ctx = makeCtx()
    const first = startAutoBackup(ctx, { dshHome: home })
    assert.equal(first.isStopped(), false)
    assert.equal(ctx.effects.length, 1, '定时器必须登记在 effect 里（否则禁用插件时清不掉）')
    assert.match(ctx.logs.at(-1), /自动备份调度已启动/)

    // HMR 重跑 apply()：旧的必须让位，新的接手 —— 既不能叠加，也不能两个都停
    const second = startAutoBackup(ctx, { dshHome: home })
    assert.equal(first.isStopped(), true, '旧调度器必须被停掉（否则备份次数翻倍）')
    assert.equal(second.isStopped(), false)

    // 另一个 DSH_HOME 互不影响
    const other = await makeTmp()
    try {
      const third = startAutoBackup(ctx, { dshHome: other })
      assert.equal(second.isStopped(), false, '别的 DSH_HOME 不该把它的调度器顶掉')
      assert.equal(third.isStopped(), false)
      // 禁用插件：effect 的 disposer 要把定时器清掉
      for (const effect of ctx.effects) effect.dispose()
      assert.equal(second.isStopped(), true)
      assert.equal(third.isStopped(), true)
      // 再停一次是幂等的（卸载路径可能重复调用）
      second.stop()
      assert.equal(second.isStopped(), true)
    } finally {
      await rm(other, { recursive: true, force: true })
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('describe：给界面/工具的概况来自同一份判据', async () => {
  const home = await makeTmp()
  try {
    await configure(home, { autoIntervalMinutes: 60, autoDaily: false })
    const base = Date.UTC(2026, 0, 1, 10, 0, 0)
    const runner = createAutoBackupRunner({ ctx: {}, dshHome: home, push: async () => ({ ok: true, value: {} }), now: () => base, startedAt: base })
    const auto = await runner.describe()
    assert.equal(auto.enabled, true)
    assert.equal(auto.intervalMinutes, 60)
    assert.equal(auto.daily, false)
    assert.equal(auto.due, false, '刚启动 → 不到点')
    assert.equal(auto.nextDueAt, new Date(base + 3600_000).toISOString(), '下次到点 = 启动后满一个间隔')
    assert.deepEqual(Object.entries(auto).filter(([, value]) => value === undefined), [])

    // 「每天一次」开着、今天还没跑过 → 一启动就算到点（"今天还没有备份"本身就是要跑的理由）
    await writeSettings(home, { autoDaily: true })
    const withDaily = await runner.describe()
    assert.equal(withDaily.due, true)
    assert.equal(withDaily.reason, 'daily')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
