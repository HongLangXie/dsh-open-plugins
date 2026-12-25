/**
 * 自动备份的**定时器与执行**。
 *
 * 判据（该不该跑）在 `auto-state.js`；真正的备份动作在 `operations.js` 的 `pushBackup`
 * ——也就是说自动那条路与手动按钮**走的是同一条路**：公开仓库守卫、只读探测、强推语义一条不少。
 * 本文件只负责"什么时候去看一眼"以及"看完把结果记账"。
 *
 * 有界（对齐运行看护对自动动作的标准：硬上限 + 退避 + 说清原因）：
 * 失败不立刻重试（间隔计时推后一整轮），连错 {@link MAX_CONSECUTIVE_FAILURES} 次暂停并写明原因；
 * 一次只允许一个自动备份在跑；到点了也不会连推（最短间隔在判据里）。
 */
import {
  MAX_CONSECUTIVE_FAILURES,
  clearAutoPause,
  describeAuto,
  localDate,
  planAutoBackup,
  readAutoState,
  runtimeStartedAt,
  TICK_MS,
  writeAutoState,
} from './auto-state.js'
import { loadSettings, pushBackup } from './operations.js'

const text = (error) => String(error?.message ?? error)

/** 把一次成功的结果压成一行记账文字。 */
function summarise(value) {
  const written = value?.written ?? 0
  const deleted = value?.deleted?.length ?? 0
  const commits = value?.commits ?? null
  return `写入 ${written} 个文件、删除 ${deleted} 个${commits === null ? '' : `；远端 ${commits} 条提交`}`
}

/**
 * 造一个调度执行器（**不起定时器**，只暴露 `tick()`，所以能完整测）。
 *
 * @param {object} options
 * @param {object} options.ctx 宿主上下文（读令牌要用）
 * @param {string} options.dshHome
 * @param {object} [options.configDefaults] profile 传来的兜底配置
 * @param {Function} [options.push] 真正执行备份的函数（测试注入假实现；默认 {@link pushBackup}）
 * @param {Function} [options.now] 取当前时间（测试注入）
 * @param {number} [options.startedAt] 覆盖"本进程启动时刻"（测试注入）
 * @param {(line: string) => void} [options.log]
 */
export function createAutoBackupRunner({
  ctx,
  dshHome,
  configDefaults = {},
  push = pushBackup,
  now = () => Date.now(),
  startedAt,
  log = () => {},
} = {}) {
  let running = false

  /**
   * 一次检查：读设置与状态 → 判据 → 到点就真的备份一次 → 记账。**绝不抛异常**。
   *
   * `running` 必须在**第一个 await 之前**置上：不然两次检查会挤过同一道门
   * （第一次还在读设置时第二次就进来了），备份被并发跑两次。这是真机前单测抓到的一处：
   * 原来的写法把标志放在 push 前后，`await loadSettings(...)` 那一小段窗口是敞开的。
   */
  async function tickOnce() {
    if (running) return { ran: false, reason: 'busy' }
    running = true
    try {
      const at = now()
      const settings = await loadSettings(dshHome, configDefaults)
      const state = await readAutoState(dshHome)
      const base = Number.isFinite(startedAt) ? startedAt : runtimeStartedAt(at)
      const plan = planAutoBackup({ settings, state, now: at, startedAt: base, running: false })
      if (!plan.run) return { ran: false, reason: plan.reason, nextDueAt: plan.nextDueAt ?? null }

      const label = plan.kind === 'daily' ? '每日第一次' : `每 ${settings.autoIntervalMinutes} 分钟`
      const message = `自动备份（${label}）· ${new Date(at).toISOString()}`
      let result
      try {
        result = await push(ctx, {
          dshHome,
          configDefaults,
          mode: settings.autoMode === 'pin' ? 'pin' : 'rolling',
          skipIfUnchanged: settings.autoSkipUnchanged !== false,
          message,
        })
      } catch (error) {
        result = { ok: false, error: { code: 'exception', message: text(error) } }
      }

      // 跑到结果就把两个计时都推到"刚刚"：成功与跳过都要，失败**也要**（否则 10 分钟后又会来一次）
      const advanced = { lastRunAt: at, lastIntervalAt: at, lastKind: plan.kind }

      if (result?.ok && result.value?.skipped === 'unchanged') {
        await writeAutoState(dshHome, {
          ...advanced,
          // 跳过也算"这一天的备份已经有着落了"：远端内容与当前完全一致，何必为了日期再推一次
          lastDailyDate: localDate(at),
          lastResult: 'skipped',
          lastMessage: '内容与远端一致，已跳过推送',
          consecutiveFailures: 0,
          paused: false,
          pausedReason: null,
          skips: state.skips + 1,
        }, at)
        log('自动备份：内容与远端一致，跳过推送')
        return { ran: true, kind: plan.kind, result: 'skipped' }
      }

      if (result?.ok) {
        const summary = summarise(result.value)
        await writeAutoState(dshHome, {
          ...advanced,
          lastDailyDate: localDate(at),
          lastResult: 'ok',
          lastMessage: summary,
          consecutiveFailures: 0,
          paused: false,
          pausedReason: null,
          runs: state.runs + 1,
        }, at)
        log(`自动备份完成（${label}）：${summary}`)
        return { ran: true, kind: plan.kind, result: 'ok', message: summary }
      }

      // 失败：**不重试**（间隔计时已推后一整轮），连错到上限就暂停并写明原因（不许无声地一直推）
      const failures = state.consecutiveFailures + 1
      const paused = failures >= MAX_CONSECUTIVE_FAILURES
      const failure = text(result?.error?.message ?? '未知错误').split('\n')[0].slice(0, 300)
      await writeAutoState(dshHome, {
        ...advanced,
        lastResult: 'failed',
        lastMessage: failure,
        consecutiveFailures: failures,
        paused,
        pausedReason: paused ? failure : null,
      }, at)
      log(paused
        ? `自动备份连续失败 ${failures} 次，**已暂停**（在设置页点「重新启用」恢复）：${failure}`
        : `自动备份失败（第 ${failures} 次，下次仍按到点条件重试）：${failure}`)
      return { ran: true, kind: plan.kind, result: 'failed', paused, message: failure }
    } finally {
      running = false
    }
  }

  /** 带兜底的 tick：任何异常都变成一条日志与一个"这次没跑"的结果。 */
  async function tick() {
    try {
      return await tickOnce()
    } catch (error) {
      log(`自动备份检查失败（已忽略这一次）：${text(error)}`)
      return { ran: false, reason: 'error', message: text(error) }
    }
  }

  return {
    tick,
    isRunning: () => running,
    /** 给工具/界面用的一份概况。 */
    describe: async () => describeAuto({
      dshHome,
      settings: await loadSettings(dshHome, configDefaults),
      state: await readAutoState(dshHome),
      now: now(),
      startedAt: Number.isFinite(startedAt) ? startedAt : runtimeStartedAt(now()),
    }),
    /** 解除暂停（工具与界面共用）。 */
    resume: () => clearAutoPause(dshHome, now()),
  }
}

/**
 * `globalThis` 上的调度器注册表：`dshHome → handle`。
 *
 * 为什么是注册表而不是"一进程只跑一次"的死标记：HMR 会**重跑 `apply()`**。
 * 死标记的两种坏结局——旧定时器被框架撤销、新的又被标记拦住 → 自动备份从此不跑；
 * 或者旧定时器没被撤销、新的也装上 → 每改一次源码就多一个定时器、备份次数翻倍。
 * 注册表按 `dshHome` 索引，重跑时**先停旧的再装新的**，两种情形都对。
 *
 * 必须放 `globalThis`：模块级变量在热重载时会跟着重置，兜不住"上一个模块装的定时器"。
 */
const REGISTRY_KEY = '__dshGitBackupAutoBackup'

function schedulerRegistry() {
  const scope = globalThis
  if (!(scope[REGISTRY_KEY] instanceof Map)) scope[REGISTRY_KEY] = new Map()
  return scope[REGISTRY_KEY]
}

/**
 * 启动自动备份调度（在 `index.js` 的 `apply()` 里调用）。
 *
 * 定时器包在 `ctx.effect` 里 → 插件被禁用/卸载时会被清掉（"禁用再启用，行为必须与重启一致"）。
 * @param {object} ctx
 * @param {{ dshHome: string, configDefaults?: object }} options
 * @returns {{ stop: () => void, tick: Function, isStopped: () => boolean }}
 */
export function startAutoBackup(ctx, { dshHome, configDefaults = {} } = {}) {
  const registry = schedulerRegistry()
  // 同一个 DSH_HOME 只允许一个：HMR 重跑 apply() 时旧的必须让位
  const previous = registry.get(dshHome)
  if (previous && typeof previous.stop === 'function') {
    try {
      previous.stop()
    } catch {
      // 停不掉也不能拦着装新的
    }
  }

  const runner = createAutoBackupRunner({
    ctx,
    dshHome,
    configDefaults,
    log: (line) => ctx.logger?.info?.(`git-backup: ${line}`),
  })

  let stopped = false
  const handle = {
    tick: runner.tick,
    isStopped: () => stopped,
    stop() {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      if (registry.get(dshHome) === handle) registry.delete(dshHome)
    },
  }

  const timer = setInterval(() => {
    if (!stopped) void runner.tick()
  }, TICK_MS)
  // 不阻止进程退出（同 sentinel / restart 两个先例）
  if (typeof timer.unref === 'function') timer.unref()
  registry.set(dshHome, handle)

  ctx.effect(() => () => handle.stop(), 'git-backup: 自动备份调度定时器')
  ctx.logger?.info?.(`git-backup: 自动备份调度已启动（每 ${TICK_MS / 1000} 秒检查一次触发条件；时间间隔按运行时间计）`)
  return handle
}
