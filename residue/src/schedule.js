/**
 * 定时清理：判据（**纯函数**）+ 状态落盘 + 证据落盘 + 定时器。
 *
 * 需求（设计文档第九节）：
 * 清理的触发方式也应有设置，例如直接清理或按固定间隔清理。
 *
 * 分成三块，是为了让"该不该跑"能当纯函数完整测到（时间、状态、设置都能喂进来）：
 *   `settings.js`（配置）→ 本文件（判据 + 记账 + 证据）→ `operations.js` 的 {@link cleanSafeBounded}（真动手）。
 *
 * ## 有界规则（原则 7，逐条可查）
 *
 * | 规则 | 落点 |
 * | :--- | :--- |
 * | 只清"安全"档，危险/需确认档一律不动 | `operations.js` 的 `boundSafeSelection`（`tier !== 'safe'` 直接跳过） |
 * | 每次最多搬 {@link MAX_TARGETS_PER_RUN} 个路径 | 同上（超出部分留到下一轮，并记进证据） |
 * | 每次总量最多 {@link MAX_BYTES_PER_RUN} | 同上 |
 * | 清理 = 搬进隔离区，**绝不真删除** | 复用 `quarantineItems`（可逐字节还原） |
 * | 每次都落盘一份证据 | {@link writeEvidence} → `<DSH_HOME>/residue/runs/<id>.json` |
 * | 触发频率下限 = **一天** | `normalizeIntervalDays` 夹取 + {@link MIN_GAP_MS}（界面上只有 1/3/7 三档） |
 * | 重启后**不重复清** | 上次执行时间落盘在 `schedule-state.json`，到点条件按墙上时钟算 |
 * | 连错 3 次自己停下并写明原因 | {@link MAX_CONSECUTIVE_FAILURES} |
 * | 证据目录不会无限长 | {@link EVIDENCE_KEEP}（只保留最近 N 份） |
 */
import { readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'

import { readJson, writeJsonAtomic } from './json-store.js'
import { MAX_BYTES_PER_RUN, MAX_TARGETS_PER_RUN, cleanSafeBounded } from './operations.js'
import { newBatchId } from './quarantine.js'
import {
  INTERVAL_TIERS,
  MIN_INTERVAL_DAYS,
  loadSettings,
  normalizeIntervalDays,
  runsDir,
  settingsFile,
  stateFile,
} from './settings.js'

const text = (error) => String(error?.message ?? error)
const firstLine = (value) => text(value).split('\n')[0].slice(0, 300)

/** 一天（毫秒）。 */
export const DAY_MS = 24 * 60 * 60 * 1000

/** 两次自动清理之间的**硬性最短间隔**：一天（触发频率下限，原则 7）。 */
export const MIN_GAP_MS = DAY_MS

/**
 * 定时器"看一眼到点没有"的周期。
 *
 * 它**不是**清理频率：真正的门是 {@link MIN_GAP_MS} 与档位，所以一小时看一次也不可能一天清两次。
 * 取一小时是为了让"到点"这件事不被拖太久，同时避免分钟级轮询（原则 7 第四条：自动化不能变成刷屏源）。
 */
export const TICK_MS = 60 * 60 * 1000

/** 连错几次就自己停下（有界：不许无声地一直试）。 */
export const MAX_CONSECUTIVE_FAILURES = 3

/** 证据文件只保留最近这么多份（有界：证据目录不能无限长）。 */
export const EVIDENCE_KEEP = 100

/** 状态文件的初始形状。全部字段都有确定类型，读坏了也能兜回来。 */
const EMPTY_STATE = Object.freeze({
  lastRunAt: 0,
  lastResult: null,
  lastMessage: '',
  lastBatch: null,
  evidenceFile: null,
  consecutiveFailures: 0,
  paused: false,
  pausedReason: null,
  runs: 0,
  cappedRuns: 0,
  updatedAt: 0,
})

/** 一次执行的结果分类（只认这三种，别的一律当"没记录过"）。 */
const RESULTS = ['cleaned', 'nothing', 'failed']

/** 兜底规整：文件坏了、字段缺了、类型不对，一律回到可用状态（**不许抛**）。 */
export function normalizeScheduleState(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const num = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Math.floor(Number(value)) : 0)
  const str = (value) => (typeof value === 'string' ? value : '')
  return {
    lastRunAt: num(input.lastRunAt),
    lastResult: RESULTS.includes(input.lastResult) ? input.lastResult : null,
    lastMessage: str(input.lastMessage),
    lastBatch: typeof input.lastBatch === 'string' && input.lastBatch ? input.lastBatch : null,
    evidenceFile: typeof input.evidenceFile === 'string' && input.evidenceFile ? input.evidenceFile : null,
    consecutiveFailures: num(input.consecutiveFailures),
    paused: input.paused === true,
    pausedReason: str(input.pausedReason) || null,
    runs: num(input.runs),
    cappedRuns: num(input.cappedRuns),
    updatedAt: num(input.updatedAt),
  }
}

/** 读定时状态。文件不存在、内容坏了都返回初始状态（**读不到不是错误**）。 */
export async function readScheduleState(dshHome) {
  try {
    const raw = await readJson(stateFile(dshHome))
    return raw === undefined ? normalizeScheduleState(EMPTY_STATE) : normalizeScheduleState(raw)
  } catch {
    // 半截/损坏的 JSON：宁可当成"没执行过"，也不能让状态文件把定时清理整个挡下来
    return normalizeScheduleState(EMPTY_STATE)
  }
}

/** 合并写状态（原子写）。 */
export async function writeScheduleState(dshHome, patch, now = Date.now()) {
  const current = await readScheduleState(dshHome)
  const next = normalizeScheduleState({ ...current, ...(patch ?? {}), updatedAt: now })
  await writeJsonAtomic(stateFile(dshHome), next)
  return next
}

/**
 * **纯函数**：这一轮该不该自动清一次。
 *
 * 判据顺序（每一条都有测试守着）：
 * 1. 触发方式不是 `scheduled` → `manual`（默认，什么都不做）；
 * 2. 被暂停（连错到顶）→ `paused`；
 * 3. 从没执行过（刚打开定时、或状态文件被删）→ `never-run`：**这一轮不跑**，
 *    第一次执行放在一个完整间隔之后（"刚打开就清"是最容易让人意外的行为）；
 * 4. 距上次执行不足一个间隔 → `not-due`（含时钟回拨：`clock-back`，宁可不动）；
 * 5. 否则 → 该跑。
 *
 * @param {object} input
 * @param {object} input.settings 生效设置（`cleanTrigger` / `cleanIntervalDays`）
 * @param {object} input.state 定时状态（{@link readScheduleState} 的形状）
 * @param {number} [input.now]
 * @returns {{ run: boolean, kind: 'scheduled', intervalDays: number, intervalMs: number, reason: string, dueAt: number|null }}
 */
export function planScheduledCleanup({ settings, state, now = Date.now() } = {}) {
  const s = settings ?? {}
  const st = normalizeScheduleState(state)
  const intervalDays = normalizeIntervalDays(s.cleanIntervalDays)
  // 真正的下限：取档位换算与 MIN_GAP_MS 的较大者（两道门，任何一道都不会被绕过）
  const intervalMs = Math.max(MIN_GAP_MS, intervalDays * DAY_MS)
  const base = { run: false, kind: 'scheduled', intervalDays, intervalMs, reason: 'not-due', dueAt: null }

  if (s.cleanTrigger !== 'scheduled') return { ...base, reason: 'manual' }
  if (st.paused === true) return { ...base, reason: 'paused' }
  if (st.lastRunAt <= 0) return { ...base, reason: 'never-run', dueAt: now + intervalMs }

  const dueAt = st.lastRunAt + intervalMs
  const since = now - st.lastRunAt
  if (since < 0) return { ...base, reason: 'clock-back', dueAt }
  if (since < intervalMs) return { ...base, reason: 'not-due', dueAt }
  return { run: true, intervalDays, intervalMs, reason: 'scheduled-due', dueAt: now }
}

/** 毫秒时间戳 → ISO 串；0/无效 → null（工具与界面返回值里**不许有 undefined**）。 */
function iso(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

/**
 * 给设置页 / 工具看的一份概况。全部字段都有值（没有的用 null），可以直接进 JSON。
 * @param {{ dshHome: string, settings: object, state: object, now?: number }} input
 */
export function describeSchedule({ dshHome, settings, state, now = Date.now() } = {}) {
  const s = settings ?? {}
  const st = normalizeScheduleState(state)
  const plan = planScheduledCleanup({ settings: s, state: st, now })
  return {
    trigger: s.cleanTrigger === 'scheduled' ? 'scheduled' : 'manual',
    enabled: s.cleanTrigger === 'scheduled',
    intervalDays: plan.intervalDays,
    intervalTiers: [...INTERVAL_TIERS],
    minIntervalDays: MIN_INTERVAL_DAYS,
    paused: st.paused === true,
    pausedReason: st.pausedReason,
    due: plan.run,
    // 触发判据的当前结论（manual / never-run / not-due / paused / scheduled-due…），排障时一眼看出"为什么没跑"
    reason: plan.run ? 'scheduled-due' : plan.reason,
    lastRunAt: iso(st.lastRunAt),
    lastResult: st.lastResult,
    lastMessage: st.lastMessage,
    lastBatch: st.lastBatch,
    evidenceFile: st.evidenceFile,
    runs: st.runs,
    cappedRuns: st.cappedRuns,
    consecutiveFailures: st.consecutiveFailures,
    nextDueAt: iso(plan.dueAt),
    minGapMinutes: MIN_GAP_MS / 60_000,
    tickMinutes: TICK_MS / 60_000,
    maxTargetsPerRun: MAX_TARGETS_PER_RUN,
    maxBytesPerRun: MAX_BYTES_PER_RUN,
    maxConsecutiveFailures: MAX_CONSECUTIVE_FAILURES,
    evidenceKeep: EVIDENCE_KEEP,
    settingsFile: settingsFile(dshHome),
    stateFile: stateFile(dshHome),
    runsDir: runsDir(dshHome),
  }
}

/** 一份证据的文件路径：`<DSH_HOME>/residue/runs/<id>.json`。 */
export function evidenceFile(dshHome, id) {
  return path.join(runsDir(dshHome), `${id}.json`)
}

/** 落盘一份证据（原子写）。**每次定时执行都要有一份**，无论成功、无事可做还是失败。 */
export async function writeEvidence(dshHome, evidence) {
  const file = evidenceFile(dshHome, evidence.id)
  await writeJsonAtomic(file, evidence)
  return file
}

/** 只保留最近 `keep` 份证据（都形如 `<id>.json`），返回删掉了几份。 */
export async function pruneEvidence(dshHome, keep = EVIDENCE_KEEP) {
  let names
  try {
    names = await readdir(runsDir(dshHome))
  } catch {
    return 0
  }
  const files = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const full = path.join(runsDir(dshHome), name)
    try {
      files.push({ full, name, mtime: (await stat(full)).mtimeMs })
    } catch {
      // 竞态：刚被别的东西删掉了，忽略
    }
  }
  files.sort((a, b) => (b.mtime - a.mtime) || b.name.localeCompare(a.name))
  let removed = 0
  for (const file of files.slice(keep)) {
    await rm(file.full, { force: true })
    removed += 1
  }
  return removed
}

/**
 * 造一个定时清理执行器（**不起定时器**，只暴露 `tick()`，所以能完整测）。
 *
 * @param {object} options
 * @param {string} options.dshHome
 * @param {object} [options.configDefaults] profile 传来的兜底配置
 * @param {Function} [options.clean] 真正执行清理的函数（测试注入假实现；默认 {@link cleanSafeBounded}）
 * @param {Function} [options.now] 取当前时间（测试注入假时钟）
 * @param {number} [options.keepEvidence] 证据保留份数（测试注入小值）
 * @param {(line: string) => void} [options.log]
 */
export function createScheduledCleanupRunner({
  dshHome,
  configDefaults = {},
  clean = cleanSafeBounded,
  now = () => Date.now(),
  keepEvidence = EVIDENCE_KEEP,
  log = () => {},
} = {}) {
  let running = false

  /**
   * 一次检查：读设置与状态 → 判据 → 到点就真的清一次 → 记账 + 落证据。**绝不抛异常**。
   *
   * `running` 必须在**第一个 await 之前**置上：否则两次检查会挤过同一道门（第一次还在读设置时第二次就进来了）。
   */
  async function tickOnce() {
    if (running) return { ran: false, reason: 'busy', evidenceFile: null, message: null, dueAt: null }
    running = true
    const at = now()
    let state = normalizeScheduleState(EMPTY_STATE)
    try {
      const settings = await loadSettings(dshHome, configDefaults)
      state = await readScheduleState(dshHome)
      const plan = planScheduledCleanup({ settings, state, now: at })
      if (!plan.run) {
        return { ran: false, reason: plan.reason, evidenceFile: null, message: null, dueAt: plan.dueAt ?? null }
      }

      const note = `定时清理（每 ${plan.intervalDays} 天）`
      let outcome
      try {
        outcome = await clean(dshHome, {
          maxTargets: MAX_TARGETS_PER_RUN,
          maxBytes: MAX_BYTES_PER_RUN,
          note,
          now: at,
        })
      } catch (error) {
        outcome = { ok: false, error: { code: 'exception', message: text(error) } }
      }

      if (!outcome?.ok) {
        const message = firstLine(outcome?.error?.message ?? '未知错误')
        const failures = state.consecutiveFailures + 1
        const paused = failures >= MAX_CONSECUTIVE_FAILURES
        const evidence = {
          id: newBatchId(new Date(at)),
          at: new Date(at).toISOString(),
          trigger: 'scheduled',
          reason: 'failed',
          intervalDays: plan.intervalDays,
          home: dshHome,
          note,
          batch: null,
          dir: null,
          moved: 0,
          bytes: 0,
          links: 0,
          scanned: 0,
          planned: { groups: 0, targets: 0, bytes: 0 },
          caps: { maxTargets: MAX_TARGETS_PER_RUN, maxBytes: MAX_BYTES_PER_RUN },
          capped: { groups: 0, targets: 0, bytes: 0, reason: null },
          skipped: [],
          untouchedDanger: 0,
          untouchedDangerReason: '只清安全档：危险/需确认档一律不动',
          error: { code: outcome?.error?.code ?? 'unknown', message },
          durationMs: Math.max(0, now() - at),
        }
        const file = await writeEvidence(dshHome, evidence)
        await pruneEvidence(dshHome, keepEvidence)
        await writeScheduleState(dshHome, {
          lastRunAt: at,
          lastResult: 'failed',
          lastMessage: message,
          lastBatch: null,
          evidenceFile: file,
          consecutiveFailures: failures,
          paused,
          pausedReason: paused ? message : null,
        }, at)
        log(paused
          ? `定时清理连续失败 ${failures} 次，**已暂停**（在设置页点「重新启用」恢复）：${message}`
          : `定时清理失败（第 ${failures} 次，下次仍按到点条件再试）：${message}`)
        return { ran: true, result: 'failed', paused, message, evidenceFile: file }
      }

      const value = outcome.value
      const cappedHit = (value.capped?.groups ?? 0) > 0 || (value.capped?.targets ?? 0) > 0
      const evidence = {
        id: newBatchId(new Date(at)),
        at: new Date(at).toISOString(),
        trigger: 'scheduled',
        reason: value.applied ? 'scheduled-due' : 'no-safe-items',
        intervalDays: plan.intervalDays,
        home: dshHome,
        note,
        batch: value.batch ?? null,
        dir: value.dir ?? null,
        moved: value.moved ?? 0,
        bytes: value.bytes ?? 0,
        links: value.links ?? 0,
        scanned: value.scanned ?? 0,
        planned: {
          groups: value.planned?.groups ?? 0,
          targets: value.planned?.targets ?? 0,
          bytes: value.planned?.bytes ?? 0,
        },
        caps: { maxTargets: MAX_TARGETS_PER_RUN, maxBytes: MAX_BYTES_PER_RUN },
        // "跳过几项、为什么"：被每次上限挡住的部分
        capped: {
          groups: value.capped?.groups ?? 0,
          targets: value.capped?.targets ?? 0,
          bytes: value.capped?.bytes ?? 0,
          reason: value.capped?.reason ?? null,
        },
        // 搬动失败/被隔离层拒收的（原样留在原地，数据没丢）
        skipped: value.skipped ?? [],
        // 危险/需确认档：**一个都没动**，这里如实报数量与原因
        untouchedDanger: value.untouchedDanger ?? 0,
        untouchedDangerReason: '只清安全档：危险/需确认档一律不动',
        durationMs: Math.max(0, now() - at),
      }
      const file = await writeEvidence(dshHome, evidence)
      await pruneEvidence(dshHome, keepEvidence)
      const message = value.applied
        ? `搬进隔离区 ${value.moved} 项（批次 ${value.batch}）`
        : '安全档没有可清的东西'
      await writeScheduleState(dshHome, {
        lastRunAt: at,
        lastResult: value.applied ? 'cleaned' : 'nothing',
        lastMessage: message,
        lastBatch: value.batch ?? null,
        evidenceFile: file,
        consecutiveFailures: 0,
        paused: false,
        pausedReason: null,
        runs: state.runs + 1,
        cappedRuns: state.cappedRuns + (cappedHit ? 1 : 0),
      }, at)
      log(`定时清理：${message}${cappedHit ? `（达到每次上限，还有 ${value.capped?.targets ?? 0} 个路径留到下一轮）` : ''}`)
      return {
        ran: true,
        result: value.applied ? 'cleaned' : 'nothing',
        moved: value.moved ?? 0,
        batch: value.batch ?? null,
        capped: value.capped ?? null,
        evidenceFile: file,
        message,
      }
    } catch (error) {
      const message = firstLine(error)
      try {
        await writeScheduleState(dshHome, {
          lastRunAt: at,
          lastResult: 'failed',
          lastMessage: message,
          consecutiveFailures: state.consecutiveFailures + 1,
        }, at)
      } catch {
        // 记不上账也不能让定时器炸掉
      }
      log(`定时清理检查失败（已忽略这一次）：${message}`)
      return { ran: false, reason: 'error', message, evidenceFile: null }
    } finally {
      running = false
    }
  }

  /** 带兜底的 tick：任何异常都变成一条日志与一个"这次没跑"的结果。 */
  async function tick() {
    try {
      return await tickOnce()
    } catch (error) {
      log(`定时清理检查失败（已忽略这一次）：${text(error)}`)
      return { ran: false, reason: 'error', message: text(error), evidenceFile: null }
    }
  }

  return {
    tick,
    isRunning: () => running,
    /** 给界面/工具用的一份概况。 */
    describe: async () => describeSchedule({
      dshHome,
      settings: await loadSettings(dshHome, configDefaults),
      state: await readScheduleState(dshHome),
      now: now(),
    }),
  }
}

/**
 * `globalThis` 上的调度器注册表：`dshHome → handle`。
 *
 * 为什么是注册表而不是"一进程只跑一次"的死标记：HMR 会**重跑 `apply()`**。
 * 死标记的两种坏结局——旧定时器被框架撤销、新的又被标记拦住 → 定时清理从此不跑；
 * 或者旧定时器没被撤销、新的也装上 → 每次改源码就多一个定时器。注册表按 `dshHome` 索引，
 * 重跑时**先停旧的再装新的**，两种情形都对（与 git-backup 的自动备份同一个写法与理由）。
 */
const REGISTRY_KEY = '__dshResidueScheduledCleanup'

function schedulerRegistry() {
  const scope = globalThis
  if (!(scope[REGISTRY_KEY] instanceof Map)) scope[REGISTRY_KEY] = new Map()
  return scope[REGISTRY_KEY]
}

/**
 * 启动定时清理（在 `index.js` 的 `apply()` 里调用）。
 *
 * 定时器包在 `ctx.effect` 里 → 插件被禁用/卸载时会被清掉（"禁用再启用，行为必须与重启一致"）。
 * @param {object} ctx
 * @param {{ dshHome: string, configDefaults?: object }} options
 * @returns {{ tick: Function, describe: Function, isRunning: Function, isStopped: () => boolean, stop: () => void }}
 */
export function startScheduledCleanup(ctx, { dshHome, configDefaults = {} } = {}) {
  const registry = schedulerRegistry()
  const previous = registry.get(dshHome)
  if (previous && typeof previous.stop === 'function') {
    try {
      previous.stop()
    } catch {
      // 停不掉也不能拦着装新的
    }
  }

  const runner = createScheduledCleanupRunner({
    dshHome,
    configDefaults,
    log: (line) => ctx.logger?.info?.(`residue: ${line}`),
  })

  let stopped = false
  const handle = {
    tick: runner.tick,
    describe: runner.describe,
    isRunning: runner.isRunning,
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
  // 不阻止进程退出（同 git-backup / sentinel / restart 三个先例）
  if (typeof timer.unref === 'function') timer.unref()
  registry.set(dshHome, handle)

  ctx.effect(() => () => handle.stop(), 'residue: 定时清理调度定时器')
  // 开机立刻判一次到点条件：**不会**因此多清一次（到点条件看的是落盘的上次执行时间）。
  // 不立刻判的话，宿主若频繁重启，定时清理可能永远等不到第一次 tick。
  void runner.tick()
  ctx.logger?.info?.(
    `residue: 定时清理调度已启动（每 ${TICK_MS / 60_000} 分钟看一眼到点没有；真正动手的间隔下限是 ${MIN_INTERVAL_DAYS} 天）`,
  )
  return handle
}
