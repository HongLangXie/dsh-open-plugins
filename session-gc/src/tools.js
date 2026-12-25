/**
 * agent 工具层。三条纪律（与 `residue` 同源）：
 *
 * 1. **看是默认**：`session_gc_scan` 只读，给出清单与理由，不删任何东西。
 * 2. **删必须先出计划**：`session_gc_clean` 不给 `apply` 时只返回"会删哪些"。
 * 3. **彻底清空最难做**：`session_gc_purge` 要 `apply` + `confirm` 两个开关同时给，
 *    而且只销毁隔离区里已有的批次（不碰活数据）。
 *
 * 另加一条本插件独有的：**工具不提供"绕过活会话检查"的开关**。
 * `force` 只表示"忽略必须已归档"，活会话与钉住照样拦。
 */
import { listSessions } from './inventory.js'
import { listBatches, purgeBatch } from './delete-op.js'
import { deleteSessionFamily } from './family-delete.js'
import { listEvidence, readEvidence } from './evidence.js'
import { classifyLiveness, describeLiveness, makeLivenessProbe } from './liveness.js'
import { describeSelection, formatBytes, selectExpired } from './retention.js'
import { describeRetention, RETENTION_TIERS, normalizeSettings } from './settings.js'
import { describeSchedule, runCleanup } from './schedule.js'
import { loadSettings, readScheduleState } from './store.js'
import { orphanTempDirs, scanSpillDirs, spillKeysOf } from './tempfiles.js'
import { scanTempArtifacts } from './temp-artifacts.js'

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    details: {},
  },
  required: ['ok', 'summary'],
  additionalProperties: false,
}

/** 档位清单（工具与界面共用一份，避免两处口径）。 */
function resolveTierList() {
  return [
    { id: 'off', label: '不自动删除', days: 0 },
    ...RETENTION_TIERS.map((tier) => ({ id: tier.id, label: tier.label, days: tier.days })),
  ]
}

function render(_args, value) {
  const lines = [String(value?.summary ?? '(没有输出)')]
  if (value?.details !== undefined) {
    lines.push('', '```json', JSON.stringify(value.details, null, 2), '```')
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 注册工具。
 * @param {object} ctx 宿主上下文（需要 ctx.tools）
 * @param {{ dshHome: string, config?: object }} options
 */
export function registerTools(ctx, options = {}) {
  const dshHome = options.dshHome

  const defaults = options.config ?? {}

  ctx.tools.register({
    name: 'session_gc_scan',
    description:
      '列出 DSH 的会话，标注每个的体积、年龄、是否已归档、是否活着，并按当前保留期档位算出「这一轮会删哪些、为什么留其余的」。只读，不删任何东西。想知道「归档的会话现在能清多少」时用它。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '最多列多少条会话，默认 30，上限 200' },
        onlyArchived: { type: 'boolean', description: '只列已归档的会话（默认 false 列全部）' },
        includeTemp: { type: 'boolean', description: '是否连带统计 %TEMP% 里的 spill 临时目录，默认 true' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args) {
      const limit = Math.min(Math.max(Number(args?.limit) || 30, 1), 200)
      const settings = await loadSettings(dshHome, defaults)
      const inventory = await listSessions(dshHome)
      if (!inventory.ok) return { ok: false, summary: inventory.reason }

      const probe = makeLivenessProbe(ctx)
      const selection = selectExpired(inventory.sessions, { settings, livenessOf: probe })
      let rows = args?.onlyArchived === true ? inventory.sessions.filter((s) => s.archived === true) : inventory.sessions
      rows = rows.slice(0, limit)

      const tempReport = args?.includeTemp === false
        ? null
        : await (async () => {
          const keys = spillKeysOf(inventory.sessions.map((session) => session.id))
          const scanned = await scanSpillDirs({ liveSpillKeys: keys })
          if (!scanned.ok) return { ok: false, reason: scanned.reason }
          const orphans = orphanTempDirs(scanned.entries)
          // 临时产物（`%TEMP%` 下 `dsh-*` 里超过门槛的）：按年龄算，不按会话归属。
          const ageDays = Number.isFinite(settings.tempArtifactAgeDays) ? settings.tempArtifactAgeDays : 7
          const artifacts = await scanTempArtifacts({ minAgeMs: ageDays * 86400000 })
          return {
            ok: true,
            dirs: scanned.entries.length,
            bytes: scanned.entries.reduce((sum, entry) => sum + entry.bytes, 0),
            orphans: orphans.length,
            orphanBytes: orphans.reduce((sum, entry) => sum + entry.bytes, 0),
            artifacts: artifacts.ok
              ? {
                count: artifacts.entries.length,
                bytes: artifacts.entries.reduce((sum, entry) => sum + entry.bytes, 0),
                names: artifacts.entries.slice(0, 10).map((entry) => entry.name),
              }
              : { ok: false, reason: artifacts.reason },
          }
        })()

      const details = {
        archiveSetReadable: inventory.archiveOk,
        retention: describeRetention(settings),
        tiers: resolveTierList(),
        selection: {
          tier: selection.tier?.id ?? null,
          /** 候选是"族根"的个数。 */
          candidates: selection.candidates.length,
          /** 真正会删掉的会话数（整族展开后）。与 candidates 不同，这才是删除量。 */
          sessionsToDelete: selection.totals?.sessionsToDelete ?? 0,
          bytesToDelete: selection.totals?.bytesToDelete ?? 0,
          /** 候选里带子会话的族有几个、平均多大。 */
          familyRoots: selection.candidates.filter((s) => (s.familySize ?? 1) > 1).length,
          largestFamily: selection.candidates.reduce((max, s) => Math.max(max, s.familySize ?? 1), 1),
          skipped: selection.skipped.slice(0, 20),
          truncated: selection.truncated,
        },
        totals: {
          sessions: inventory.sessions.length,
          bytes: inventory.sessions.reduce((sum, s) => sum + s.bytes, 0),
          archived: inventory.sessions.filter((s) => s.archived === true).length,
          archivedBytes: inventory.sessions.filter((s) => s.archived === true).reduce((sum, s) => sum + s.bytes, 0),
          /** 有父会话的子会话数（整族删除会连带删掉它们）。 */
          childSessions: inventory.sessions.filter((s) => s.parentSession !== null).length,
          childBytes: inventory.sessions.filter((s) => s.parentSession !== null).reduce((sum, s) => sum + s.bytes, 0),
        },
        temp: tempReport,
        sessions: rows.map((session) => ({
          id: session.id,
          title: session.title,
          mb: Math.round((session.bytes / 1024 / 1024) * 10) / 10,
          archived: session.archived,
          pinned: session.pinned,
          liveness: classifyLiveness(ctx, session.id),
          mtime: new Date(session.mtimeMs).toISOString(),
          /** 这条会话是不是某个会话的子会话（整族删除时会被连带）。 */
          isChild: session.parentSession !== null,
          parentSession: session.parentSession,
          delegationDepth: session.delegationDepth,
        })),
        more: Math.max(0, (args?.onlyArchived === true
          ? inventory.sessions.filter((s) => s.archived === true).length
          : inventory.sessions.length) - rows.length),
      }

      return {
        ok: true,
        summary: `${describeSelection(selection)}\n已归档 ${details.totals.archived} 个（${formatBytes(details.totals.archivedBytes)}），全部 ${details.totals.sessions} 个（${formatBytes(details.totals.bytes)}）；其中 ${details.totals.childSessions} 个是子会话（${formatBytes(details.totals.childBytes)}），整族删除会连带它们。` +
          (tempReport?.ok ? `\n临时目录 ${tempReport.dirs} 个（${formatBytes(tempReport.bytes)}），其中孤儿 ${tempReport.orphans} 个（${formatBytes(tempReport.orphanBytes)}）。` : '') +
          (tempReport?.artifacts && tempReport.artifacts.ok !== false
            ? `\n临时产物（超过保留期的 dsh-* 目录）${tempReport.artifacts.count} 个（${formatBytes(tempReport.artifacts.bytes)}）。`
            : ''),
        details,
      }
    },
  })

  ctx.tools.register({
    name: 'session_gc_clean',
    description:
      '按保留期档位删除已归档会话（先搬进可还原的隔离区，不是直接抹掉）。默认只出计划；给 apply:true 才动手。force:true 表示「不限已归档」，但活会话与钉住的会话一律不删。每次最多 50 个 / 512 MB，超出的留到下一轮。',
    parameters: {
      type: 'object',
      properties: {
        apply: { type: 'boolean', description: 'true 才真的删；默认只返回计划' },
        force: { type: 'boolean', description: 'true 表示忽略「必须已归档」（界面勾选强制删除走这条），但仍然不删活会话与钉住的' },
        only: {
          type: 'array',
          items: { type: 'string' },
          description: '只处理这些会话 id（界面勾选时用）；不给则按档位全量选',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args) {
      const settings = await loadSettings(dshHome, defaults)
      const force = args?.force === true
      const only = Array.isArray(args?.only) ? args.only : null

      if (args?.apply !== true) {
        const inventory = await listSessions(dshHome)
        if (!inventory.ok) return { ok: false, summary: inventory.reason }
        if (!inventory.archiveOk) return { ok: false, summary: `归档集合读不到（${inventory.reason}），不会删任何会话。` }
        const probe = makeLivenessProbe(ctx)
        const pool = only === null ? inventory.sessions : inventory.sessions.filter((s) => only.includes(s.id))
        const selection = force
          ? { tier: { label: '强制' }, candidates: pool, skipped: [], totals: { eligible: pool.length }, truncated: { sessions: 0, bytes: 0 } }
          : selectExpired(pool, { settings, livenessOf: probe, maxSessions: only === null ? undefined : pool.length })
        const famRoots = selection.candidates.filter((s) => (s.familySize ?? 1) > 1)
        const sessionsToDelete = selection.totals?.sessionsToDelete ?? selection.candidates.length
        const bytesToDelete = selection.totals?.bytesToDelete
          ?? selection.candidates.reduce((sum, s) => sum + s.bytes, 0)
        return {
          ok: true,
          summary: `【计划，未动手】${describeSelection(selection)}` +
            (famRoots.length > 0
              ? `\n**含整族删除**：${famRoots.length} 个族根带子会话，实际会删 ${sessionsToDelete} 个会话（${formatBytes(bytesToDelete)}）——子会话多数没被标记归档，但它们属于这些族，留着就是孤儿。`
              : '') +
            '\n给 apply:true 才会真的删（删进隔离区，可还原）。',
          details: {
            retention: describeRetention(settings),
            forced: force,
            familyExpansion: {
              roots: selection.candidates.length,
              rootsWithChildren: famRoots.length,
              sessionsToDelete,
              bytesToDelete,
            },
            candidates: selection.candidates.slice(0, 50).map((s) => ({
              id: s.id,
              title: s.title,
              mb: Math.round((s.bytes / 1024 / 1024) * 10) / 10,
              archived: s.archived,
              ageDays: s.ageDays ?? null,
              /** `1` = 没有子会话；大于 1 表示整族会被一起删。 */
              familySize: s.familySize ?? 1,
              familyBytes: s.familyBytes ?? s.bytes,
            })),
            skipped: selection.skipped.slice(0, 30),
          },
        }
      }

      const result = await runCleanup(ctx, { dshHome, defaults, mode: 'manual', only, force })
      if (result.blocked) return { ok: false, summary: `本轮被拦下：${result.blocked}`, details: result.evidence }
      const evidence = result.evidence
      const bytes = evidence.deleted.reduce((sum, record) => sum + (record.bytes ?? 0), 0)
      const tempBytes = evidence.deleted.reduce((sum, record) => sum + (record.temp?.bytes ?? 0), 0)
      const families = Array.isArray(evidence.families) ? evidence.families : []
      const artifactBytes = evidence.tempArtifacts?.bytes ?? 0
      const artifactCount = evidence.tempArtifacts?.removed ?? 0
      return {
        ok: evidence.failed.length === 0,
        summary: `删除 ${evidence.deleted.length} 个会话（${formatBytes(bytes)}）` +
          (families.length > 0 ? `，涉及 ${families.length} 个族` : '') +
          (evidence.failed.length > 0 ? `，${evidence.failed.length} 个失败` : '') +
          (tempBytes > 0 ? `，连带清掉临时文件 ${formatBytes(tempBytes)}` : '') +
          (artifactCount > 0 ? `，临时产物 ${artifactCount} 个（${formatBytes(artifactBytes)}）` : '') +
          ((evidence.orphanTemp?.removed ?? 0) > 0 ? `，孤儿临时目录 ${evidence.orphanTemp.removed} 个（${formatBytes(evidence.orphanTemp.bytes)}）` : '') +
          `\n删掉的东西在隔离区，可逐字节还原；「彻底清空」才不可恢复。证据：${evidence.evidenceFile ?? '(未落盘)'}`,
        details: {
          batchId: evidence.batchId ?? null,
          families,
          deleted: evidence.deleted.map((record) => ({ id: record.sessionId, bytes: record.bytes, temp: record.temp })),
          failed: evidence.failed,
          orphanTemp: evidence.orphanTemp ?? null,
          tempArtifacts: evidence.tempArtifacts ?? null,
          evidenceFile: evidence.evidenceFile ?? null,
        },
      }
    },
  })

  ctx.tools.register({
    name: 'session_gc_admin',
    description:
      '看这个插件的运行情况与隔离区：当前的保留期档位、上次执行结果、最近几轮证据、隔离区里有哪些批次。action 默认 status；action=evidence 看某轮详情（给 file）；action=purge 销毁某一批（需要 apply+confirm 两个开关，**不可恢复**）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'evidence', 'purge'], description: '默认 status' },
        file: { type: 'string', description: 'action=evidence 时的证据文件名' },
        batch: { type: 'string', description: 'action=purge 时的批次 id' },
        apply: { type: 'boolean', description: 'action=purge 必须为 true' },
        confirm: { type: 'boolean', description: 'action=purge 必须同时为 true（不可恢复）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args) {
      const action = String(args?.action ?? 'status')

      if (action === 'evidence') {
        const payload = await readEvidence(dshHome, args?.file)
        if (payload === null) return { ok: false, summary: `找不到证据文件：${args?.file}` }
        return { ok: true, summary: `证据 ${args.file}`, details: payload }
      }

      if (action === 'purge') {
        if (args?.apply !== true || args?.confirm !== true) {
          return { ok: false, summary: '彻底销毁需要同时给 apply:true 与 confirm:true —— 这是不可恢复的动作。' }
        }
        const result = await purgeBatch(dshHome, args?.batch)
        if (!result.ok) return { ok: false, summary: `销毁失败：${result.error}` }
        return {
          ok: true,
          summary: `已彻底销毁批次 ${args.batch}（${result.files} 个文件 / ${formatBytes(result.bytes)}），不可恢复。`,
        }
      }

      const settings = await loadSettings(dshHome, defaults)
      const state = await readScheduleState(dshHome)
      const schedule = describeSchedule({ settings, state })
      const batches = await listBatches(dshHome)
      const evidenceList = await listEvidence(dshHome, 10)
      return {
        ok: true,
        summary: `保留期：${describeRetention(settings)}\n触发：${schedule.trigger === 'scheduled' ? `定时（每 ${schedule.intervalDays} 天检查）` : '手动'}；上次：${schedule.lastMessage || '(还没跑过)'}\n隔离区：${batches.length} 批（${formatBytes(batches.reduce((sum, b) => sum + b.bytes, 0))}）`,
        details: {
          retention: describeRetention(settings),
          tiers: resolveTierList(),
          settings,
          schedule,
          batches: batches.map((batch) => ({
            id: batch.id,
            files: batch.files,
            mb: Math.round((batch.bytes / 1024 / 1024) * 10) / 10,
            sessions: batch.sessions,
            createdAt: batch.createdAt,
          })),
          evidence: evidenceList,
        },
      }
    },
  })
}

export { normalizeSettings }
