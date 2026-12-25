/**
 * 自动备份的**纯逻辑 + 状态落盘**。
 *
 * 需求（设计文档第二节第 8 条）：
 * 在**运行时间内开始计时，每运行多久后备份一次**，同时**也允许每天（本地日期变了）触发一次备份**。
 *
 * 这个文件里**没有定时器、不碰网络、不碰 git**——只有"该不该跑"的判据与那份状态文件。
 * 定时器在 `scheduler.js`，真正的备份动作在 `operations.js` 的 `pushBackup`。
 * 分成这样是为了让判据能当纯函数完整测到（时间、状态、设置都能喂进来）。
 *
 * 状态文件：`<DSH_HOME>/git-backup/auto-state.json`（与 settings.json 同处插件目录，**不落工作区**）。
 */
import path from 'node:path'

import { readJson, writeJsonAtomic } from './paths.js'
import { clampIntervalMinutes, pluginDir } from './settings.js'

/** 连错几次就自己停下（有界：不能无声地一直推）。 */
export const MAX_CONSECUTIVE_FAILURES = 3
/** 两次自动备份之间至少隔这么久——防"每日"与"间隔"在同一分钟撞上连推两次。 */
export const MIN_GAP_MS = 10 * 60_000
/** 多久检查一次触发条件。 */
export const TICK_MS = 60_000

/**
 * 本进程的启动时刻（毫秒）。**只在第一次调用时记下**，之后一直返回它。
 *
 * 为什么模块级变量在这里可以接受（restart 插件那份规范说"跨 HMR 别用模块级变量"）：
 * 它只用来当"运行时间内计时"的零点，热重载后跟着重置是**想要的行为**（新的调度器就是新的一轮计时）；
 * 而"一进程只跑一次"那种语义才必须放 `globalThis`（见 scheduler.js 的注册表）。
 */
let processStartedAt = null

/** 取本进程的启动时刻（第一次调用时确定）。 */
export function runtimeStartedAt(now = Date.now()) {
  if (processStartedAt === null) processStartedAt = now
  return processStartedAt
}

/** 状态文件路径。 */
export function autoStateFile(dshHome) {
  return path.join(pluginDir(dshHome), 'auto-state.json')
}

/** 本地日期 `YYYY-MM-DD`。**必须是本地**：使用者口径是"本地日期变了"，UTC 会在非零时区的凌晨错位。 */
export function localDate(at = Date.now()) {
  const date = new Date(at)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 下一个本地零点（"每日"触发的最晚时刻，用来显示"下次大约什么时候"）。 */
export function nextLocalMidnight(at = Date.now()) {
  const date = new Date(at)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0).getTime()
}

/** 状态文件的初始形状。全部字段都有确定类型，读坏了也能兜回来。 */
const EMPTY_STATE = Object.freeze({
  lastRunAt: 0,
  lastIntervalAt: 0,
  lastDailyDate: '',
  lastKind: null,
  lastResult: null,
  lastMessage: '',
  consecutiveFailures: 0,
  paused: false,
  pausedReason: null,
  runs: 0,
  skips: 0,
  updatedAt: 0,
})

/** 兜底规整：文件坏了、字段缺了、类型不对，一律回到可用状态（**不许抛**）。 */
export function normalizeAutoState(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const num = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Math.floor(Number(value)) : 0)
  const text = (value) => (typeof value === 'string' ? value : '')
  return {
    lastRunAt: num(input.lastRunAt),
    lastIntervalAt: num(input.lastIntervalAt),
    lastDailyDate: /^\d{4}-\d{2}-\d{2}$/.test(text(input.lastDailyDate)) ? input.lastDailyDate : '',
    lastKind: input.lastKind === 'interval' || input.lastKind === 'daily' ? input.lastKind : null,
    lastResult: ['ok', 'skipped', 'failed'].includes(input.lastResult) ? input.lastResult : null,
    lastMessage: text(input.lastMessage),
    consecutiveFailures: num(input.consecutiveFailures),
    paused: input.paused === true,
    pausedReason: text(input.pausedReason) || null,
    runs: num(input.runs),
    skips: num(input.skips),
    updatedAt: num(input.updatedAt),
  }
}

/** 读状态。文件不存在、内容坏了都返回初始状态（**读不到不是错误**）。 */
export async function readAutoState(dshHome) {
  try {
    return normalizeAutoState(await readJson(autoStateFile(dshHome)))
  } catch {
    // 半截/损坏的 JSON：宁可当成"没跑过"，也不能让状态文件把自动备份整个挡下来
    return normalizeAutoState(EMPTY_STATE)
  }
}

/** 合并写状态（原子写）。 */
export async function writeAutoState(dshHome, patch, now = Date.now()) {
  const current = await readAutoState(dshHome)
  const next = normalizeAutoState({ ...current, ...(patch ?? {}), updatedAt: now })
  await writeJsonAtomic(autoStateFile(dshHome), next)
  return next
}

/**
 * 解除暂停（界面的「重新启用」/ 工具 `git_backup_auto action=resume`）。
 *
 * 顺手把 `lastRunAt` 清零：失败时它被推到了"刚刚"，不清理的话解除暂停后还要白等 10 分钟（最短间隔）。
 * `lastIntervalAt` **不动**——间隔该不该到点仍按"运行时间内计时"来算，不因为人点了一下就提前推一次。
 */
export async function clearAutoPause(dshHome, now = Date.now()) {
  return writeAutoState(dshHome, {
    paused: false,
    pausedReason: null,
    consecutiveFailures: 0,
    lastRunAt: 0,
    lastMessage: '已重新启用（失败计数清零）',
  }, now)
}

/** 手动暂停（工具用）。 */
export async function pauseAuto(dshHome, reason = '手动暂停', now = Date.now()) {
  return writeAutoState(dshHome, { paused: true, pausedReason: reason }, now)
}

/** 从一堆时刻里挑最早的（null/undefined 忽略）。一个都没有就是 null。 */
function soonest(...candidates) {
  const values = candidates.filter((value) => Number.isFinite(value))
  return values.length ? Math.min(...values) : null
}

/**
 * **纯函数**：现在该不该自动备份一次。
 *
 * @param {object} input
 * @param {object} input.settings 生效设置（`autoBackup` / `autoIntervalMinutes` / `autoDaily`）
 * @param {object} input.state 自动备份状态（{@link readAutoState} 的形状）
 * @param {number} [input.now]
 * @param {number} [input.startedAt] 本进程启动时刻（"运行时间内计时"的零点）
 * @param {boolean} [input.running] 是否已有一个自动备份在跑
 * @returns {{ run: boolean, kind: 'interval'|'daily'|null, reason: string, nextDueAt: number|null, dueAt: number|null }}
 */
export function planAutoBackup({ settings, state, now = Date.now(), startedAt, running = false } = {}) {
  const s = settings ?? {}
  const st = normalizeAutoState(state)
  const base = Number.isFinite(startedAt) ? startedAt : now
  const minutes = clampIntervalMinutes(s.autoIntervalMinutes)
  const intervalOn = minutes > 0
  const dailyOn = s.autoDaily === true

  // 间隔的零点 = max(本进程启动时刻, 上次间隔备份时刻)。
  // 取 max 的两个作用：① 进程重启后从零算（"运行时间内计时"）；② 本进程内跑过一次之后往后推一整轮。
  const intervalBase = Math.max(base, st.lastIntervalAt)
  const intervalDueAt = intervalOn ? intervalBase + minutes * 60_000 : null
  const dailyDue = dailyOn && st.lastDailyDate !== localDate(now)
  const nextDueAt = soonest(intervalDueAt, dailyOn ? nextLocalMidnight(now) : null)

  const idle = { run: false, kind: null, nextDueAt, dueAt: nextDueAt }
  if (running) return { ...idle, reason: 'busy' }
  if (s.autoBackup !== true) return { ...idle, reason: 'disabled' }
  if (!s.repoUrl || !s.branch) return { ...idle, reason: 'not-configured' }
  if (st.paused === true) return { ...idle, reason: 'paused' }
  if (!intervalOn && !dailyOn) return { ...idle, reason: 'no-trigger' }

  // 最短间隔：只在"上次跑过、且时间没往回跳"时生效（时钟回拨不该把自动备份永久锁死）
  const sinceLastRun = now - st.lastRunAt
  if (st.lastRunAt > 0 && sinceLastRun >= 0 && sinceLastRun < MIN_GAP_MS) {
    const gateAt = st.lastRunAt + MIN_GAP_MS
    return { run: false, kind: null, reason: 'min-gap', dueAt: soonest(gateAt, nextDueAt) ?? gateAt, nextDueAt }
  }

  // 每日优先：它更稀有，而且"今天还没有备份"这件事比"又过了一个间隔"更该被保证
  if (dailyDue) return { run: true, kind: 'daily', reason: 'daily-due', nextDueAt, dueAt: now }
  if (intervalDueAt !== null && now >= intervalDueAt) {
    return { run: true, kind: 'interval', reason: 'interval-due', nextDueAt, dueAt: now }
  }
  return { ...idle, reason: 'not-due' }
}

/** 毫秒时间戳 → ISO 串；0/无效 → null（工具返回值里**不许有 undefined**）。 */
function iso(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

/**
 * 给状态页 / 工具看的自动备份概况。全部字段都有值（没有的用 null），可以直接进 JSON。
 * @param {object} input
 * @param {string} input.dshHome
 * @param {object} input.settings
 * @param {object} input.state
 * @param {number} [input.now]
 * @param {number} [input.startedAt]
 */
export function describeAuto({ dshHome, settings, state, now = Date.now(), startedAt } = {}) {
  const s = settings ?? {}
  const st = normalizeAutoState(state)
  const plan = planAutoBackup({ settings: s, state: st, now, startedAt: startedAt ?? runtimeStartedAt(now) })
  return {
    enabled: s.autoBackup === true,
    intervalMinutes: clampIntervalMinutes(s.autoIntervalMinutes),
    daily: s.autoDaily === true,
    mode: s.autoMode === 'pin' ? 'pin' : 'rolling',
    skipUnchanged: s.autoSkipUnchanged !== false,
    paused: st.paused === true,
    pausedReason: st.pausedReason,
    // 触发判据的当前结论（未到点/忙/暂停/未配置…），排障时一眼看出"为什么没跑"
    reason: plan.run ? plan.kind : plan.reason,
    due: plan.run,
    lastRunAt: iso(st.lastRunAt),
    lastKind: st.lastKind,
    lastResult: st.lastResult,
    lastMessage: st.lastMessage,
    consecutiveFailures: st.consecutiveFailures,
    runs: st.runs,
    skips: st.skips,
    startedAt: iso(Number.isFinite(startedAt) ? startedAt : runtimeStartedAt(now)),
    nextDueAt: iso(plan.dueAt),
    minGapMinutes: MIN_GAP_MS / 60_000,
    maxConsecutiveFailures: MAX_CONSECUTIVE_FAILURES,
    stateFile: autoStateFile(dshHome),
  }
}
