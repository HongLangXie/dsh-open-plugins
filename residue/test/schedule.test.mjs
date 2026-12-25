/**
 * 定时清理（`src/schedule.js`）的测试：**有界规则**逐条守住。
 *
 * 需求：清理的触发方式也应有设置，例如直接清理或按固定间隔清理。
 * 于是"多久清理一次"必须真的是有界的（原则 7），这个文件就是为了让下面每一条**不可能悄悄失效**：
 *   1. 间隔**下限**一天（低于一天的配置不许生效）；
 *   2. 每次**项数上限**（超出的留在原位，并如实记账）；
 *   3. **危险/需确认档一个都不许被自动清**；
 *   4. **重启后不重复清**（上次执行时间落盘，判据按假时钟推进，不真等）；
 *   5. 失败也不许紧贴重试，连错到顶自己停下；
 *   6. 每次执行都落一份**证据**（时间、清了几项、跳过几项、为什么）。
 *
 * 全部跑在临时沙箱的假 `DSH_HOME` 上，并造**真的断链**与**真的孤儿目录**（设计文档第七节第 4 条）。
 *
 * 跑法：node --test test/schedule.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MAX_BYTES_PER_RUN, MAX_TARGETS_PER_RUN, boundSafeSelection, cleanSafeBounded, listQuarantine } from '../src/operations.js'
import {
  DAY_MS,
  MAX_CONSECUTIVE_FAILURES,
  createScheduledCleanupRunner,
  describeSchedule,
  normalizeScheduleState,
  planScheduledCleanup,
  pruneEvidence,
  readScheduleState,
  startScheduledCleanup,
  writeEvidence,
  writeScheduleState,
} from '../src/schedule.js'
import { normalizeSettings, runsDir, writeSettings } from '../src/settings.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'residue-schedule-'))

/** 存在性用 `lstat`：断链也是"存在"（`stat` 会跟随它、然后报 ENOENT，测不出"链接还在不在"）。 */
async function exists(target) {
  try {
    await lstat(target)
    return true
  } catch {
    return false
  }
}

/**
 * 造一个有"安全档 + 需确认档"的小 HOME（与 `operations.test.mjs` 同款）：
 * 3 个旧安装日志 + 1 组断链（安全档）、1 个孤儿数据目录（**需确认档**）。
 */
async function makeHome({ logs = 8 } = {}) {
  const home = await makeTmp()
  const desktop = path.join(home, 'profiles', 'desktop')
  await mkdir(desktop, { recursive: true })
  await writeFile(path.join(desktop, 'package.json'), JSON.stringify({ name: 'p', dependencies: {} }))
  const logsRoot = path.join(desktop, '.plugin-manager', 'logs')
  for (let i = 1; i <= logs; i++) {
    const dir = path.join(logsRoot, `operation-${String(i).padStart(3, '0')}`)
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, 'pnpm.log')
    await writeFile(file, `log ${i}\n`)
    // mtime 要显式设，否则同一秒内写入的顺序不稳，"哪几个算旧"就飘了
    const when = new Date(Date.now() - (logs - i) * 60_000)
    await utimes(file, when, when)
    await utimes(dir, when, when)
  }
  return home
}

/** 再补上断链（安全档）与孤儿数据目录（需确认档）。 */
async function addLinkAndOrphan(home) {
  const link = path.join(home, 'profiles', 'node_modules', 'dsh-gone')
  await mkdir(path.dirname(link), { recursive: true })
  await symlink(path.join(home, 'gone-tree'), link, 'junction')
  const orphan = path.join(home, 'dsh-sync')
  await mkdir(orphan, { recursive: true })
  await writeFile(path.join(orphan, 'settings.json'), '{}')
  return { link, orphan }
}

/** 无损 JSON 检查（宿主要求；`undefined` 与 NaN 会让工具调用直接失败）。 */
function assertLossless(value, where = '$') {
  if (value === undefined) assert.fail(`${where} 是 undefined——宿主会判定"不是无损 JSON"`)
  if (typeof value === 'number' && !Number.isFinite(value)) assert.fail(`${where} 是 ${value}——JSON 会把它变成 null`)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertLossless(item, `${where}[${index}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) assertLossless(inner, `${where}.${key}`)
  }
}

test('判据（纯函数）：手动默认不跑；从没执行过不跑；不足一天不跑；到点才跑', () => {
  const now = 1_700_000_000_000
  const settings = { cleanTrigger: 'scheduled', cleanIntervalDays: 1 }

  // ① 默认是手动：**不配置就什么都不自动做**
  const manual = planScheduledCleanup({ settings: { cleanTrigger: 'manual' }, state: { lastRunAt: now - 30 * DAY_MS }, now })
  assert.equal(manual.run, false)
  assert.equal(manual.reason, 'manual')
  assert.equal(manual.dueAt, null)

  // ② 从没执行过（刚打开定时、或状态文件被删）：这一轮不跑，第一次放在一个完整间隔之后
  const never = planScheduledCleanup({ settings, state: {}, now })
  assert.equal(never.run, false)
  assert.equal(never.reason, 'never-run')
  assert.equal(never.dueAt, now + DAY_MS)

  // ③ 没到点
  const notDue = planScheduledCleanup({ settings, state: { lastRunAt: now - 60 * 60 * 1000 }, now })
  assert.equal(notDue.reason, 'not-due')
  assert.equal(notDue.dueAt, now - 60 * 60 * 1000 + DAY_MS)

  // ④ 到点
  const due = planScheduledCleanup({ settings, state: { lastRunAt: now - DAY_MS }, now })
  assert.equal(due.run, true)
  assert.equal(due.reason, 'scheduled-due')
  assert.equal(due.intervalDays, 1)

  // ⑤ 时钟回拨：宁可不动，也不要按错的时间去清
  assert.equal(planScheduledCleanup({ settings, state: { lastRunAt: now + DAY_MS }, now }).reason, 'clock-back')
  // ⑥ 连错到顶被暂停
  assert.equal(planScheduledCleanup({ settings, state: { lastRunAt: now - 9 * DAY_MS, paused: true }, now }).reason, 'paused')

  // ⑦ 档位下限是一天：拿 0.01 天来配也**不可能**变成"每 14 分钟清一次"
  const subDay = planScheduledCleanup({
    settings: { cleanTrigger: 'scheduled', cleanIntervalDays: 0.01 },
    state: { lastRunAt: now - 2 * 60 * 60 * 1000 },
    now,
  })
  assert.equal(subDay.intervalDays, 1)
  assert.equal(subDay.intervalMs, DAY_MS)
  assert.equal(subDay.run, false, '只过了 2 小时，一天还没到')

  // ⑧ 三档各按自己的天数算
  const three = planScheduledCleanup({ settings: { cleanTrigger: 'scheduled', cleanIntervalDays: 3 }, state: { lastRunAt: now - 2 * DAY_MS }, now })
  assert.equal(three.run, false)
  assert.equal(three.dueAt, now + DAY_MS)
})

test('状态文件兜底：坏输入一律回到可用状态，绝不抛', () => {
  assert.deepEqual(normalizeScheduleState(undefined), {
    lastRunAt: 0, lastResult: null, lastMessage: '', lastBatch: null, evidenceFile: null,
    consecutiveFailures: 0, paused: false, pausedReason: null, runs: 0, cappedRuns: 0, updatedAt: 0,
  })
  const messy = normalizeScheduleState({
    lastRunAt: '1700000000000', lastResult: '什么鬼', lastBatch: 5, evidenceFile: 7,
    consecutiveFailures: -3, paused: 'yes', pausedReason: 9, runs: '4',
  })
  assert.equal(messy.lastRunAt, 1_700_000_000_000)
  assert.equal(messy.lastResult, null, '不认识的结果分类当成"没记录过"')
  assert.equal(messy.lastBatch, null)
  assert.equal(messy.evidenceFile, null)
  assert.equal(messy.consecutiveFailures, 0)
  assert.equal(messy.paused, false, '只有真正的 true 才算暂停')
  assert.equal(messy.pausedReason, null)
  assert.equal(messy.runs, 4)
})

test('有界选择（纯函数）：**危险/需确认档永不被自动清**，且项数/总量上限生效', () => {
  const items = [
    { kind: 'orphan-data-dir', tier: 'confirm', targets: ['/orphan'], bytes: 10 },
    { kind: 'stale-backup', tier: 'confirm', targets: ['/bak'], bytes: 10 },
    { kind: 'dangling-link', tier: 'safe', targets: ['/l1', '/l2', '/l3'], bytes: 0 },
    { kind: 'old-install-log', tier: 'safe', targets: ['/log1'], bytes: 100 },
    { kind: 'undeclared-package', tier: 'confirm', targets: ['/pkg'], bytes: 10 },
  ]

  // ① 默认：只有安全档
  const all = boundSafeSelection(items)
  assert.deepEqual(all.items.map((item) => item.kind), ['dangling-link', 'old-install-log'])
  assert.ok(all.items.every((item) => item.tier === 'safe'))
  assert.equal(all.targets, 4)
  assert.equal(all.capped.groups, 0)
  assert.ok(!all.items.some((item) => item.kind === 'orphan-data-dir'), '危险档不许进结果')
  // 这一层**没有"点名清"这条路**（`applyCleanup` 才有，而且那是人按的动作）
  assert.ok(!boundSafeSelection(items, { maxTargets: 1000 }).items.some((item) => item.tier === 'confirm'))

  // ② 项数上限：4 个路径只搬得下 2 个 —— 一组断链被截断，剩下的如实记账
  const capped = boundSafeSelection(items, { maxTargets: 2 })
  assert.equal(capped.targets, 2)
  assert.deepEqual(capped.items.map((item) => item.kind), ['dangling-link'])
  assert.deepEqual(capped.items[0].targets, ['/l1', '/l2'], '只搬得下前两条链接')
  assert.equal(capped.capped.groups, 2, '被截断的断链组 + 整个放不下的日志项')
  assert.equal(capped.capped.targets, 2, '1 条链接 + 1 个日志')
  assert.match(capped.capped.reason, /下一轮/)

  // ③ 总量上限：整项都放不下就跳过它（不做"半个目录"那种搬法）
  const small = boundSafeSelection(items, { maxBytes: 50 })
  assert.deepEqual(small.items.map((item) => item.kind), ['dangling-link'])
  assert.equal(small.capped.groups, 1)
  assert.equal(small.capped.bytes, 100)

  // ④ 上限本身要有具体数值（有界 = 能说出数字）
  assert.ok(MAX_TARGETS_PER_RUN > 0 && MAX_TARGETS_PER_RUN <= 1000)
  assert.ok(MAX_BYTES_PER_RUN > 0)
})

test('真机路径：定时清一次只搬安全档、危险档一个不动，并落一份证据', async () => {
  const home = await makeHome()
  const { link, orphan } = await addLinkAndOrphan(home)
  const clock = { at: Date.now() }
  try {
    // 默认（手动）：一次都不清
    const idle = createScheduledCleanupRunner({ dshHome: home, now: () => clock.at })
    const skipped = await idle.tick()
    assert.equal(skipped.ran, false)
    assert.equal(skipped.reason, 'manual')
    assert.equal(await exists(link), true)
    assert.equal(await exists(orphan), true)

    // 打开定时清理，并把"上次执行"设成两天前（= 已到点）
    await writeSettings(home, { cleanTrigger: 'scheduled', cleanIntervalDays: 1 })
    await writeScheduleState(home, { lastRunAt: clock.at - 2 * DAY_MS }, clock.at)

    const runner = createScheduledCleanupRunner({ dshHome: home, now: () => clock.at })
    const result = await runner.tick()
    assert.equal(result.ran, true)
    assert.equal(result.result, 'cleaned')
    assert.equal(result.moved, 4, '3 个旧日志 + 1 条断链')
    assert.equal(await exists(link), false, '安全档的断链被搬走了')
    assert.equal(await exists(orphan), true, '**需确认档的孤儿目录一个字节都不能动**')
    assert.equal(await exists(path.join(orphan, 'settings.json')), true)

    // 记账：上次执行时间、结果、批次
    const state = await readScheduleState(home)
    assert.equal(state.lastRunAt, clock.at)
    assert.equal(state.lastResult, 'cleaned')
    assert.equal(state.runs, 1)
    assert.equal(state.consecutiveFailures, 0)
    assert.equal(state.paused, false)

    // 证据落盘：时间、清了几项、跳过几项、为什么
    assert.ok(state.evidenceFile && await exists(state.evidenceFile), '必须落一份证据')
    assert.ok(state.evidenceFile.startsWith(runsDir(home)), '证据要在 <DSH_HOME>/residue/runs/ 下')
    const evidence = JSON.parse(await readFile(state.evidenceFile, 'utf8'))
    for (const key of ['id', 'at', 'trigger', 'reason', 'intervalDays', 'capped', 'skipped', 'untouchedDanger', 'caps', 'durationMs']) {
      assert.ok(key in evidence, `证据里缺字段 ${key}`)
    }
    assert.equal(evidence.trigger, 'scheduled')
    assert.equal(evidence.reason, 'scheduled-due')
    assert.equal(evidence.moved, 4)
    assert.equal(evidence.bytes > 0, true)
    assert.equal(evidence.capped.groups, 0, '这次没撞上限')
    assert.deepEqual(evidence.skipped, [])
    assert.equal(evidence.untouchedDanger, 2, '需确认档（孤儿数据目录 + 本插件自己的 residue 目录）一个都没动')
    assert.match(evidence.untouchedDangerReason, /只清安全档/)
    assert.equal(evidence.caps.maxTargets, MAX_TARGETS_PER_RUN)
    assert.equal(evidence.caps.maxBytes, MAX_BYTES_PER_RUN)

    // 清理 = **搬进隔离区**（可还原），不是删除
    const batches = await listQuarantine(home)
    assert.equal(batches.value.batches.length, 1)
    assert.equal(batches.value.batches[0].totals.count, 4)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('每次项数上限真的生效：超出的留在原位，下一轮才清', async () => {
  const home = await makeHome()
  await addLinkAndOrphan(home)
  try {
    // 一共 4 个安全档路径，把上限压到 2 看它守不守
    const first = await cleanSafeBounded(home, { maxTargets: 2 })
    assert.equal(first.ok, true)
    assert.equal(first.value.applied, true)
    assert.equal(first.value.moved, 2)
    assert.ok(first.value.capped.targets >= 2, '被上限挡下的部分要如实报出来')
    assert.match(first.value.capped.reason, /下一轮/)

    // 剩下 2 个（1 个旧日志 + 1 条断链）——**还在**，下一轮才清
    const second = await cleanSafeBounded(home, { maxTargets: 200 })
    assert.equal(second.value.moved, 2)

    // 再清就真的没有了（而且不许假装清过）
    const third = await cleanSafeBounded(home, { maxTargets: 200 })
    assert.equal(third.value.applied, false)
    assert.equal(third.value.reason, 'no-safe-items')
    assert.equal(third.value.moved, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('宿主重启不会重复清（上次执行时间在盘上；判据用假时钟推进，不真等）', async () => {
  const home = await makeHome()
  await addLinkAndOrphan(home)
  const clock = { at: Date.now() }
  try {
    await writeSettings(home, { cleanTrigger: 'scheduled', cleanIntervalDays: 1 })
    await writeScheduleState(home, { lastRunAt: clock.at - 2 * DAY_MS }, clock.at)

    // 第一次（到点了）：真的清了一次
    const first = await createScheduledCleanupRunner({ dshHome: home, now: () => clock.at }).tick()
    assert.equal(first.ran, true)
    assert.equal((await readScheduleState(home)).runs, 1)
    const ranAt = clock.at

    // 模拟宿主重启：同一个 DSH_HOME、**新的执行器**（内存里什么都没有，只剩盘上的状态）
    clock.at = ranAt + 60 * 60 * 1000
    const afterRestart = await createScheduledCleanupRunner({ dshHome: home, now: () => clock.at }).tick()
    assert.equal(afterRestart.ran, false)
    assert.equal(afterRestart.reason, 'not-due')
    assert.equal((await readScheduleState(home)).runs, 1, '重启后没有多清一次')

    // 重启后头 23 个小时里，反复"每小时看一眼"也不许清（即使每次都换一个执行器）
    for (let hour = 2; hour < 24; hour++) {
      clock.at = ranAt + hour * 60 * 60 * 1000
      const again = await createScheduledCleanupRunner({ dshHome: home, now: () => clock.at }).tick()
      assert.equal(again.ran, false, `重启后第 ${hour} 小时就清了——触发频率下限没守住`)
      assert.ok(clock.at - ranAt < DAY_MS, '循环必须停在一天之内，否则测的就不是下限了')
    }
    assert.equal((await listQuarantine(home)).value.batches.length, 1, '隔离区里始终只有一个批次')
    assert.equal((await readScheduleState(home)).runs, 1)

    // 真过了一整天：这次该清（清完发现没有安全档可清，也要如实记账 + 留证据）
    clock.at = ranAt + DAY_MS
    const next = await createScheduledCleanupRunner({ dshHome: home, now: () => clock.at }).tick()
    assert.equal(next.ran, true)
    assert.equal(next.result, 'nothing')
    const state = await readScheduleState(home)
    assert.equal(state.runs, 2, '最早执行的间隔到了就再判一次')
    assert.equal(state.lastResult, 'nothing')
    assert.equal(JSON.parse(await readFile(state.evidenceFile, 'utf8')).reason, 'no-safe-items')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('失败也有界：失败留证据、不紧贴重试、连错 3 次自己停下并写明原因', async () => {
  const home = await makeHome()
  const clock = { at: Date.now() }
  const failing = async () => ({ ok: false, error: { code: 'scan-failed', message: '模拟失败：磁盘读不动' } })
  try {
    await writeSettings(home, { cleanTrigger: 'scheduled', cleanIntervalDays: 1 })
    await writeScheduleState(home, { lastRunAt: clock.at - 2 * DAY_MS }, clock.at)
    const runner = createScheduledCleanupRunner({ dshHome: home, now: () => clock.at, clean: failing })

    const first = await runner.tick()
    assert.equal(first.result, 'failed')
    assert.equal(first.paused, false)
    // 失败也把"上次执行时间"推到刚刚 → 下一次 tick 不会紧贴着再来一次
    const immediate = await runner.tick()
    assert.equal(immediate.ran, false)
    assert.equal(immediate.reason, 'not-due')

    for (let round = 0; round < 2; round++) {
      clock.at += DAY_MS + 1000
      await runner.tick()
    }
    const state = await readScheduleState(home)
    assert.equal(MAX_CONSECUTIVE_FAILURES, 3)
    assert.equal(state.consecutiveFailures, 3)
    assert.equal(state.paused, true)
    assert.ok(state.pausedReason, '暂停必须写明原因——不许无声地停下')
    assert.match(state.pausedReason, /模拟失败/)
    assert.equal(planScheduledCleanup({
      settings: { cleanTrigger: 'scheduled', cleanIntervalDays: 1 },
      state,
      now: clock.at,
    }).reason, 'paused', '暂停之后判据必须直接回 paused')

    // 失败证据也落了盘（"为什么没清"必须留痕）
    const evidence = JSON.parse(await readFile(state.evidenceFile, 'utf8'))
    assert.equal(evidence.reason, 'failed')
    assert.equal(evidence.moved, 0)
    assert.match(evidence.error.message, /模拟失败/)
    assert.ok(await exists(state.evidenceFile))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('证据目录有界：只保留最近 N 份', async () => {
  const home = await makeTmp()
  try {
    for (const id of ['a', 'b', 'c', 'd']) {
      await writeEvidence(home, { id, at: new Date().toISOString(), moved: 0 })
    }
    assert.equal((await readdir(runsDir(home))).filter((name) => name.endsWith('.json')).length, 4)
    assert.equal(await pruneEvidence(home, 2), 2)
    assert.equal((await readdir(runsDir(home))).filter((name) => name.endsWith('.json')).length, 2)
    // 目录不存在时不抛
    assert.equal(await pruneEvidence(path.join(home, 'nope'), 2), 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('概况（给界面与工具）：字段齐全、无损 JSON、能说清"为什么还没清"', async () => {
  const home = await makeTmp()
  try {
    // 默认手动
    const manual = describeSchedule({ dshHome: home, settings: normalizeSettings(undefined), state: {}, now: 1_700_000_000_000 })
    assert.equal(manual.trigger, 'manual')
    assert.equal(manual.enabled, false)
    assert.equal(manual.reason, 'manual')
    assert.equal(manual.nextDueAt, null)
    assert.equal(manual.lastRunAt, null)
    assert.equal(manual.runs, 0)
    assert.equal(manual.minIntervalDays, 1)
    assert.deepEqual(manual.intervalTiers, [1, 3, 7])
    assert.equal(manual.maxTargetsPerRun, MAX_TARGETS_PER_RUN)
    assert.equal(manual.maxBytesPerRun, MAX_BYTES_PER_RUN)
    assert.equal(manual.runsDir, runsDir(home))
    assertLossless(manual)

    // 定时 + 3 天档：下次到点是"上次执行 + 3 天"
    const at = 1_700_000_000_000
    const scheduled = describeSchedule({
      dshHome: home,
      settings: { cleanTrigger: 'scheduled', cleanIntervalDays: 3 },
      state: { lastRunAt: at, lastResult: 'cleaned', lastMessage: '搬进隔离区 4 项' },
      now: at,
    })
    assert.equal(scheduled.enabled, true)
    assert.equal(scheduled.reason, 'not-due')
    assert.equal(scheduled.nextDueAt, new Date(at + 3 * DAY_MS).toISOString())
    assert.equal(scheduled.lastRunAt, new Date(at).toISOString())
    assertLossless(scheduled)

    // 从没执行过：说得出"还没执行过"，而不是一个空字段
    const never = describeSchedule({ dshHome: home, settings: { cleanTrigger: 'scheduled', cleanIntervalDays: 1 }, state: {}, now: at })
    assert.equal(never.reason, 'never-run')
    assert.equal(never.nextDueAt, new Date(at + DAY_MS).toISOString())
    assertLossless(never)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('生命周期：同一个 DSH_HOME 只有一个调度器（HMR 重跑 apply 不许叠加定时器）', async () => {
  const home = await makeTmp()
  try {
    const effects = []
    const ctx = {
      effect: (fn) => { const disposer = fn(); effects.push(disposer) },
      logger: { info() {} },
    }
    const first = startScheduledCleanup(ctx, { dshHome: home })
    const second = startScheduledCleanup(ctx, { dshHome: home })
    assert.equal(first.isStopped(), true, '重跑 apply 时旧的先让位')
    assert.equal(second.isStopped(), false)
    // 卸载插件 → 定时器被撤掉（"禁用再启用，行为必须与重启一致"）
    assert.equal(effects.length, 2, '每次启动都登记一处副作用')
    for (const dispose of effects) dispose()
    assert.equal(second.isStopped(), true)
    // 默认是手动清理，所以上面这两次启动**没有清任何东西**（连隔离区目录都不该出现）
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(await exists(path.join(home, 'residue', 'quarantine')), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
