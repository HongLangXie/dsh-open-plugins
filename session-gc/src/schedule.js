/**
 * 定时清理：判据（**纯函数**）+ 执行 + 定时器。
 *
 * 设置有界规则，全部来自 `residue/src/schedule.js` 那套已验证过的写法：
 *
 * | 规则 | 落点 |
 * | :--- | :--- |
 * | 只删"已归档 + 到点 + 不活 + 不钉住"的会话 | `retention.js` 的五道闸门 |
 * | 每次最多删 {@link MAX_SESSIONS_PER_RUN} 个、{@link MAX_BYTES_PER_RUN} 字节 | `retention.selectExpired` |
 * | 删除 = 搬进隔离区，**可还原** | `delete-op.deleteOneSession` |
 * | 每次都落盘一份证据 | `evidence.writeEvidence` |
 * | 触发频率下限 = **一天** | {@link MIN_GAP_MS} |
 * | 重启后**不重复清** | 上次执行时间落盘在 `schedule-state.json` |
 * | 连错 3 次自己停 | {@link MAX_CONSECUTIVE_FAILURES} |
 *
 * 另外**三条本插件独有的**：
 *   - 档位是 `off` 时定时器什么都不做（默认就是 `off`）；
 *   - 判活服务不可用的那一轮**整轮跳过**（不是"当作没人在跑"），并记一条 `blocked` 证据；
 *   - 归档集合读不到时**整轮不删**，只在证据里写明。
 */
import path from 'node:path'

import { listSessions } from './inventory.js'
import { makeLivenessProbe, readLivenessServices } from './liveness.js'
import { describeSelection, selectExpired } from './retention.js'
import { listBatches, newBatchId, writeBatchManifest } from './delete-op.js'
import { deleteSessionFamily, familyEvidence } from './family-delete.js'
import { isAutomatic, retentionTierOf } from './settings.js'
import { loadSettings, readScheduleState, writeScheduleState } from './store.js'
import { writeEvidence } from './evidence.js'
import { orphanTempDirs, removeTempDirs, scanSpillDirs, spillKeysOf } from './tempfiles.js'
import { removeTempArtifacts, scanTempArtifacts } from './temp-artifacts.js'
import { MAX_BYTES_PER_RUN, MAX_SESSIONS_PER_RUN } from './settings.js'

const text = (error) => String(error?.message ?? error)
const firstLine = (value) => text(value).split('\n')[0].slice(0, 300)

/** 一天（毫秒）。 */
export const DAY_MS = 24 * 60 * 60 * 1000

/** 两次自动清理之间的**硬性最短间隔**：一天。 */
export const MIN_GAP_MS = DAY_MS

/** 定时器"看一眼到点没有"的周期（不是清理频率，真正的门是 {@link MIN_GAP_MS}）。 */
export const TICK_MS = 60 * 60 * 1000

/** 连错几次就自己停下。 */
export const MAX_CONSECUTIVE_FAILURES = 3

/**
 * 该不该跑（**纯函数**）。
 *
 * @param {object} options
 * @param {object} options.settings
 * @param {object} options.state
 * @param {number} options.now
 * @returns {{run:boolean, reason:string, nextDueAt:number|null}}
 */
export function planScheduledRun({ settings, state, now }) {
  const tier = retentionTierOf(settings?.retentionTier)
  if (tier === null) return { run: false, reason: 'retention-off', nextDueAt: null }
  if (settings?.trigger !== 'scheduled') return { run: false, reason: 'manual-only', nextDueAt: null }
  if (state?.paused === true) return { run: false, reason: `paused: ${state?.pausedReason ?? '(无原因)'}`, nextDueAt: null }

  const lastRunAt = Number(state?.lastRunAt) || 0
  if (lastRunAt <= 0) {
    // 从没跑过：**不立刻跑**。"刚打开就删一批"是最容易让人意外的行为。
    return { run: false, reason: 'never-run', nextDueAt: now + MIN_GAP_MS }
  }
  const dueAt = lastRunAt + MIN_GAP_MS
  if (now < dueAt) return { run: false, reason: 'not-due', nextDueAt: dueAt }
  return { run: true, reason: 'due', nextDueAt: now }
}

/** 把调度情况描述成界面/工具要的形状。 */
export function describeSchedule({ settings, state, now = Date.now() }) {
  const plan = planScheduledRun({ settings, state, now })
  return {
    trigger: settings?.trigger === 'scheduled' ? 'scheduled' : 'manual',
    intervalDays: settings?.checkIntervalDays ?? 1,
    retentionTier: settings?.retentionTier ?? 'off',
    ageBasis: settings?.ageBasis ?? 'mtime',
    cleanTempFiles: settings?.cleanTempFiles !== false,
    cleanOrphanTempFiles: settings?.cleanOrphanTempFiles === true,
    cleanTempArtifacts: settings?.cleanTempArtifacts !== false,
    automatic: isAutomatic(settings),
    lastRunAt: state?.lastRunAt ?? 0,
    lastResult: state?.lastResult ?? null,
    lastMessage: state?.lastMessage ?? '',
    lastBatch: state?.lastBatch ?? null,
    consecutiveFailures: state?.consecutiveFailures ?? 0,
    paused: state?.paused === true,
    pausedReason: state?.pausedReason ?? null,
    maxSessionsPerRun: MAX_SESSIONS_PER_RUN,
    maxBytesPerRun: MAX_BYTES_PER_RUN,
    nextDueAt: plan.nextDueAt,
    willRun: plan.run,
    whyNot: plan.run ? null : plan.reason,
  }
}

/**
 * 跑一轮（**真动手**）。手动触发与定时触发走同一条路，区别只在 `mode` 字段。
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.dshHome
 * @param {object} [options.defaults] profile 传进来的兜底设置
 * @param {'manual'|'scheduled'} [options.mode]
 * @param {string[]|null} [options.only] 只处理这些 id（界面勾选）；`null` = 按档位全量选
 * @param {boolean} [options.force] 强制删除（忽略"必须已归档"，但**不忽略**活会话与钉住）
 * @param {number} [options.now]
 * @returns {Promise<object>}
 */
export async function runCleanup(ctx, options) {
  const dshHome = options.dshHome
  const mode = options.mode === 'scheduled' ? 'scheduled' : 'manual'
  const startedAt = Date.now()
  const now = Number.isFinite(options.now) ? options.now : startedAt
  const settings = await loadSettings(dshHome, options.defaults)
  const evidence = {
    startedAt,
    finishedAt: null,
    mode,
    forced: options.force === true,
    retention: { tier: settings.retentionTier, ageBasis: settings.ageBasis },
    blocked: null,
    selection: null,
    deleted: [],
    failed: [],
    batches: [],
    notes: [],
    lastResult: null,
  }

  const finish = async (blocked) => {
    if (blocked) {
      evidence.blocked = blocked
      evidence.lastResult = 'blocked'
    }
    evidence.finishedAt = Date.now()
    const file = await writeEvidence(dshHome, evidence)
    evidence.evidenceFile = file
    const state = await readScheduleState(dshHome)
    const failed = evidence.lastResult === 'failed' || evidence.lastResult === 'blocked'
    const consecutiveFailures = failed ? state.consecutiveFailures + 1 : 0
    const patch = {
      lastRunAt: startedAt,
      lastResult: evidence.lastResult,
      lastMessage: blocked ?? summaryLine(evidence),
      lastBatch: evidence.batches.at(-1)?.batchId ?? null,
      evidenceFile: file,
      consecutiveFailures,
    }
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      patch.paused = true
      patch.pausedReason = `连续 ${consecutiveFailures} 轮失败，已自动暂停（请到设置页查看证据后恢复）`
    }
    await writeScheduleState(dshHome, patch, evidence.finishedAt)
    return {
      ok: blocked === null && evidence.lastResult !== 'failed',
      blocked: blocked ?? null,
      evidence,
      batches: await listBatches(dshHome),
    }
  }

  // 判活服务不可用 → 整轮跳过（不是"当作没人在跑"）。
  const liveness = readLivenessServices(ctx)
  if (liveness.sessions === null) {
    return finish(`判活服务不可用，整轮跳过：${liveness.reason ?? '(无原因)'}`)
  }

  const inventory = await listSessions(dshHome)
  if (!inventory.ok) return finish(inventory.reason)
  if (!inventory.archiveOk) {
    return finish(`归档集合读不到（${inventory.reason}），本轮不删任何会话`)
  }

  const probe = makeLivenessProbe(ctx)
  const forced = options.force === true
  const only = Array.isArray(options.only) ? new Set(options.only.map((id) => String(id))) : null
  const pool = only === null ? inventory.sessions : inventory.sessions.filter((session) => only.has(session.id))

  // 强制删除走"逐条判"，不套保留期闸门；自动/按档位删走五道闸门。
  const selection = forced
    ? {
      tier: { days: 0, label: '强制' },
      candidates: pool,
      skipped: [],
      totals: { eligible: pool.length, eligibleBytes: pool.reduce((sum, s) => sum + s.bytes, 0), scanned: pool.length },
      truncated: { sessions: 0, bytes: 0 },
    }
    : selectExpired(pool, {
      settings,
      now,
      livenessOf: probe,
      maxSessions: only === null ? undefined : pool.length,
    })

  evidence.selection = {
    tier: selection.tier?.days === 0 ? 'forced' : (selection.tier?.id ?? null),
    candidates: selection.candidates.length,
    candidateBytes: selection.candidates.reduce((sum, session) => sum + session.bytes, 0),
    skipped: selection.skipped.slice(0, 50),
    truncated: selection.truncated,
    summary: describeSelection(selection),
  }

  const tempEntries = settings.cleanTempFiles || settings.cleanOrphanTempFiles
    ? (await scanSpillDirs({ liveSpillKeys: spillKeysOf(inventory.sessions.map((session) => session.id)) })).entries
    : []

  if (selection.candidates.length > 0) {
    const batchId = newBatchId(startedAt)
    const records = []
    const byId = new Map(inventory.sessions.map((session) => [session.id, session]))
    for (const candidate of selection.candidates) {
      // 整族删除：候选可能是"父会话 + 它的全部子孙"，按深度倒序删。
      // 单个会话就是一族（familyIds 只有它自己），走同一条路，避免两套逻辑。
      const familyIds = Array.isArray(candidate.familyIds) && candidate.familyIds.length > 0
        ? candidate.familyIds
        : [candidate.id]
      const members = familyIds.map((id) => byId.get(id)).filter(Boolean)
      if (members.length === 0) continue

      const family = await deleteSessionFamily(ctx, {
        dshHome,
        members,
        batchId,
        requireArchived: false,
        tempEntries,
        cleanTempFiles: settings.cleanTempFiles === true,
      })
      for (const record of family.records) {
        records.push(record)
        if (record.ok) evidence.deleted.push(record)
        else evidence.failed.push({ sessionId: record.sessionId, blockers: record.blockers, error: record.error })
      }
      evidence.families ??= []
      evidence.families.push(familyEvidence(candidate.id, family))
    }

    if (records.some((record) => record.ok)) {
      const manifest = {
        schemaVersion: 1,
        plugin: 'dsh-plugin-session-gc',
        batchId,
        createdAt: new Date(startedAt).toISOString(),
        mode,
        forced,
        sessions: records.filter((record) => record.ok).map((record) => record.sessionId),
        totals: {
          sessions: records.filter((record) => record.ok).length,
          bytes: records.filter((record) => record.ok).reduce((sum, record) => sum + (record.bytes ?? 0), 0),
        },
        notes: [
          '隔离区里的东西可以逐字节还原；「彻底清空」才会真删。',
          '已归档会话删掉后，它的 id 仍会留在 registry 的 archivedSessionIds 里（官方无 unarchive），这是已知代价。',
        ],
      }
      const manifestFile = await writeBatchManifest(dshHome, batchId, manifest)
      evidence.batches.push({ batchId, manifestFile, sessions: manifest.totals.sessions, bytes: manifest.totals.bytes })
    }
    evidence.batchId = batchId
  }

  // 孤儿临时目录：只有使用者显式打开开关才清。
  if (settings.cleanTempFiles === true && settings.cleanOrphanTempFiles === true) {
    const orphans = orphanTempDirs(tempEntries)
    const removed = orphans.length > 0 ? await removeTempDirs(orphans) : { removed: [], failed: [], bytes: 0 }
    evidence.orphanTemp = { removed: removed.removed.length, bytes: removed.bytes, failed: removed.failed }
  }

  // 临时产物（`%TEMP%` 下 `dsh-*` 里超过保留期的）：按**年龄**清，不按会话归属。
  // 认不出归属的东西不按会话删，但"放了两个月没人动"本身就是可以清的证据。
  if (settings.cleanTempArtifacts === true) {
    const ageDays = Number.isFinite(settings.tempArtifactAgeDays) ? settings.tempArtifactAgeDays : 7
    const scanned = await scanTempArtifacts({ now, minAgeMs: ageDays * 86400000 })
    if (!scanned.ok) {
      evidence.tempArtifacts = { ok: false, reason: scanned.reason }
    } else {
      const removed = scanned.entries.length > 0
        ? await removeTempArtifacts(scanned.entries)
        : { removed: [], failed: [], bytes: 0, skipped: 0 }
      evidence.tempArtifacts = {
        ok: true,
        scanned: scanned.entries.length,
        scannedBytes: scanned.entries.reduce((sum, entry) => sum + entry.bytes, 0),
        removed: removed.removed.length,
        bytes: removed.bytes,
        skipped: removed.skipped,
        failed: removed.failed.slice(0, 10),
        names: removed.removed.slice(0, 20).map((entry) => entry.name),
      }
    }
  }

  // 结果判定要把**临时产物**也算进去：只删了临时产物却报 `nothing-to-do` 是误导。
  const removedAnything = evidence.deleted.length > 0
    || (evidence.orphanTemp?.removed ?? 0) > 0
    || (evidence.tempArtifacts?.removed ?? 0) > 0
  evidence.lastResult = evidence.failed.length === 0
    ? (removedAnything ? 'ok' : 'nothing-to-do')
    : (removedAnything ? 'partial' : 'failed')
  return finish(null)
}

/** 一句话结果（状态里显示的）。 */
function summaryLine(evidence) {
  const deleted = evidence.deleted.length
  const failed = evidence.failed.length
  const mb = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10
  const bytes = evidence.deleted.reduce((sum, record) => sum + (record.bytes ?? 0), 0)
  const parts = [`删除 ${deleted} 个会话（${mb(bytes)} MB）`]
  if (failed > 0) parts.push(`${failed} 个失败`)
  const tempBytes = evidence.deleted.reduce((sum, record) => sum + (record.temp?.bytes ?? 0), 0)
  if (tempBytes > 0) parts.push(`连带临时文件 ${mb(tempBytes)} MB`)
  if ((evidence.orphanTemp?.removed ?? 0) > 0) {
    parts.push(`孤儿临时目录 ${evidence.orphanTemp.removed} 个（${mb(evidence.orphanTemp.bytes)} MB）`)
  }
  if ((evidence.tempArtifacts?.removed ?? 0) > 0) {
    parts.push(`临时产物 ${evidence.tempArtifacts.removed} 个（${mb(evidence.tempArtifacts.bytes)} MB）`)
  }
  if (evidence.selection?.summary) parts.push(evidence.selection.summary)
  return parts.join('；')
}

/**
 * 起定时器。默认是 `manual`，所以默认配置下这一行不会删任何东西。
 * @param {object} ctx
 * @param {{ dshHome: string, configDefaults?: object }} options
 * @returns {() => void} 停止函数
 */
export function startScheduledCleanup(ctx, options) {
  const dshHome = options.dshHome
  const defaults = options.configDefaults ?? {}
  let stopped = false
  let timer = null

  const tick = async () => {
    if (stopped) return
    try {
      const settings = await loadSettings(dshHome, defaults)
      const state = await readScheduleState(dshHome)
      const now = Date.now()
      const plan = planScheduledRun({ settings, state, now })
      if (!plan.run) {
        // **`never-run` 必须在这里"上膛"**：`lastRunAt` 一直是 0 的话，
        // `planScheduledRun` 每一轮都只会回 `never-run`，定时清理**永远不会真的跑**。
        // 界面保存设置时会上膛（`panel.js` 的 `saveSettings`），但直接写
        // `settings.json`、或从 profile 默认值进来的配置不会经过那条路——
        // 所以定时器自己也要补这一步：把"现在"记成起点，第一次执行落在一个完整间隔之后。
        if (plan.reason === 'never-run') {
          await writeScheduleState(dshHome, { lastRunAt: now }, now)
        }
        return
      }
      await runCleanup(ctx, { dshHome, defaults, mode: 'scheduled' })
    } catch (error) {
      ctx.logger?.warn?.(`session-gc: 定时检查失败 ${firstLine(error)}`)
      try {
        const state = await readScheduleState(dshHome)
        await writeScheduleState(dshHome, {
          consecutiveFailures: state.consecutiveFailures + 1,
          lastMessage: `定时检查失败：${firstLine(error)}`,
        })
      } catch {
        // 连状态都写不了，只能放弃这一轮。
      }
    }
  }

  timer = setInterval(() => { void tick() }, TICK_MS)
  timer.unref?.()

  const stop = () => {
    stopped = true
    if (timer !== null) clearInterval(timer)
    timer = null
  }
  if (typeof ctx?.effect === 'function') ctx.effect(() => stop)
  return stop
}

/** 隔离区里某一批的清单路径（界面要显示"这批是什么"）。 */
export function batchManifestPath(dshHome, batchId) {
  return path.join(dshHome, 'session-gc', 'trash', batchId, 'manifest.json')
}
