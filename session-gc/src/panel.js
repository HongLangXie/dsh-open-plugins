/**
 * 设置页的宿主半边：把本插件的动作暴露成**客户端能远程调用**的服务。
 *
 * 机制与 同类插件 同款（那一页已在真机上验证过）：
 *   宿主：`ctx.typert.register({ package, face:'host', invocations, model })` 声明接口，
 *         `ctx.reflect.provide('sessionGc', bindPanelService(service))` 把实现挂上去；
 *   客户端：`ctx.remote.$mount(REMOTE)` 后 `ctx.inject(['remote.sessionGc'])` 拿到它。
 *
 * **`bindPanelService` 不能省**：不带 `typertRemote` 绑定的普通对象会被网关拒成
 * `gateway/binding-invalid`，症状是"页面正常但所有数据拿不到"（见 {@link bindPanelService}）。
 *
 * **两侧描述符必须一一对应**（id / service / namespace / method / 参数名）：
 * 改一边必须同时改另一边，否则页面会出现但按钮点了没反应。
 *
 * 这一页的动作，危险程度是递增的，界面上的确认强度也必须跟着递增：
 *   status（只读） < listSessions（只读） < saveSettings（只改配置）
 *   < clean（搬进隔离区，可还原） < purge（**不可恢复**）
 */
import { listBatches, purgeBatch } from './delete-op.js'
import { listEvidence, readEvidence } from './evidence.js'
import { buildFamilies, listSessions } from './inventory.js'
import { classifyLiveness, makeLivenessProbe } from './liveness.js'
import { describeSelection, formatBytes, selectExpired } from './retention.js'
import { describeSchedule, runCleanup } from './schedule.js'
import { describeRetention, RETENTION_TIERS } from './settings.js'
import { loadSettings, readScheduleState, writeScheduleState, writeSettings } from './store.js'
import { orphanTempDirs, scanSpillDirs, spillKeysOf } from './tempfiles.js'

/** 远程命名空间：客户端 `client.js` 里的 NS 必须与它一致。 */
export const PANEL_NAMESPACE = 'sessionGc'

/** 包名：描述符 id 的前缀。 */
export const PANEL_PACKAGE = 'dsh-plugin-session-gc'

/** 界面上最多列这么多条会话（全量 1800+ 条会把页面拖住）。 */
const MAX_SESSIONS = 200

/**
 * 过网关的值必须是**普通 JSON**：`undefined` 字段会被整个丢掉，宿主可能判"不是无损 JSON"。
 * 做一次 JSON 往返，顺带把 undefined / 函数 / Symbol 清掉。
 * @param {unknown} value
 * @returns {unknown}
 */
function jsonSafe(value) {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return value
  }
}

/**
 * 宿主侧的调用描述符，**与 client.js 的 REMOTE.descriptors 一一对应**。
 * @returns {readonly object[]}
 */
export function panelInvocations() {
  const descriptor = (method, parameters) => Object.freeze({
    id: `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${method}`,
    service: PANEL_NAMESPACE,
    namespace: PANEL_NAMESPACE,
    method,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(parameters.map((name) => Object.freeze({
      name,
      wire: name,
      source: 'json',
      codec: Object.freeze({ mode: 'src-json' }),
    }))),
    result: Object.freeze({ mode: 'src-json' }),
  })

  return Object.freeze([
    descriptor('status', []),
    descriptor('listSessions', ['request']),
    descriptor('saveSettings', ['request']),
    descriptor('clean', ['request']),
    descriptor('purge', ['request']),
    descriptor('evidence', ['request']),
  ])
}

/** 档位清单（界面直接渲染成六个按钮 + 一个"不自动删"）。 */
function tierOptions() {
  return [
    { id: 'off', label: '不自动删除', days: 0 },
    ...RETENTION_TIERS.map((tier) => ({ id: tier.id, label: tier.label, days: tier.days })),
  ]
}

/**
 * 造面板服务对象。所有方法返回**信封**：`{ok:true,value}` 或 `{ok:false,error}`。
 * 客户端 `unwrap()` 只认这个形状，所以**不许**直接抛异常过去。
 * @param {{ dshHome: string, configDefaults?: object, ctx?: object }} options
 */
export function createPanelService({ dshHome, configDefaults = {}, ctx = null }) {
  const guard = (code, run) => async (...args) => {
    try {
      return await run(...args)
    } catch (error) {
      return { ok: false, error: { code: `${code}-failed`, message: String(error?.message ?? error) } }
    }
  }

  const scheduleView = async () => {
    const settings = await loadSettings(dshHome, configDefaults)
    const state = await readScheduleState(dshHome)
    return describeSchedule({ settings, state })
  }

  const status = guard('status', async () => {
    const settings = await loadSettings(dshHome, configDefaults)
    const inventory = await listSessions(dshHome, { withProjection: false })
    const schedule = await scheduleView()
    const batches = await listBatches(dshHome)

    let temp = null
    if (inventory.ok) {
      const scanned = await scanSpillDirs({ liveSpillKeys: spillKeysOf(inventory.sessions.map((s) => s.id)) })
      if (scanned.ok) {
        const orphans = orphanTempDirs(scanned.entries)
        temp = {
          dirs: scanned.entries.length,
          bytes: scanned.entries.reduce((sum, entry) => sum + entry.bytes, 0),
          orphans: orphans.length,
          orphanBytes: orphans.reduce((sum, entry) => sum + entry.bytes, 0),
        }
      }
    }

    return {
      ok: true,
      value: {
        settings,
        retentionLabel: describeRetention(settings),
        tiers: tierOptions(),
        schedule,
        archiveSetReadable: inventory.ok ? inventory.archiveOk : false,
        archiveReason: inventory.ok ? inventory.reason : inventory.reason,
        totals: inventory.ok
          ? {
            sessions: inventory.sessions.length,
            bytes: inventory.sessions.reduce((sum, s) => sum + s.bytes, 0),
            archived: inventory.sessions.filter((s) => s.archived === true).length,
            archivedBytes: inventory.sessions.filter((s) => s.archived === true).reduce((sum, s) => sum + s.bytes, 0),
          }
          : null,
        temp,
        batches: batches.map((batch) => ({
          id: batch.id,
          files: batch.files,
          bytes: batch.bytes,
          sessions: batch.sessions,
          createdAt: batch.createdAt,
        })),
        bonesNote: '已归档会话删掉后，它的 id 仍会留在归档集合里（官方无 unarchive），这是已知代价。',
      },
    }
  })

  /**
   * 会话清单（供勾选）。
   *
   * 排序刻意是"体积降序"：使用者要腾空间时，先看到的就是最占地方的那几个。
   *
   * 每行带上 `familySize`：勾选父会话会**连带**它的子会话一起删（整族）。
   * 实测本机 1667 个子会话挂在 200 个族里——界面上不标出来，
   * 使用者会以为只删了眼前这一条。
   */
  const listSessionsForUi = guard('listSessions', async (request) => {
    const inventory = await listSessions(dshHome)
    if (!inventory.ok) return { ok: false, error: { code: 'list-failed', message: inventory.reason } }

    const settings = await loadSettings(dshHome, configDefaults)
    const probe = makeLivenessProbe(ctx)
    const wantArchived = request?.archivedOnly === true
    const pool = wantArchived ? inventory.sessions.filter((s) => s.archived === true) : inventory.sessions
    const selection = selectExpired(pool, { settings, livenessOf: probe })
    // 族大小一次性建表：逐条调 expandFamilies 是 O(n²)，1867 个会话会卡住。
    const families = buildFamilies(inventory.sessions)
    const familySizeOf = new Map()
    for (const family of families.values()) {
      for (const id of family.ids) familySizeOf.set(id, family.ids.length)
    }

    const rows = pool.slice(0, MAX_SESSIONS).map((session) => ({
      id: session.id,
      title: session.title,
      bytes: session.bytes,
      mb: Math.round((session.bytes / 1024 / 1024) * 10) / 10,
      archived: session.archived,
      pinned: session.pinned,
      liveness: classifyLiveness(ctx, session.id),
      mtime: session.mtimeMs,
      ageDays: session.createdAt
        ? Math.round(((Date.now() - session.createdAt) / 86400000) * 10) / 10
        : Math.round(((Date.now() - session.mtimeMs) / 86400000) * 10) / 10,
      workspace: session.workspace,
      isChild: session.parentSession !== null,
      parentSession: session.parentSession,
      familySize: familySizeOf.get(session.id) ?? 1,
    }))

    return {
      ok: true,
      value: {
        rows,
        total: pool.length,
        truncated: Math.max(0, pool.length - rows.length),
        retentionLabel: describeRetention(settings),
        preview: {
          candidates: selection.candidates.length,
          /** 整族展开后真正会删的会话数（子会话会被连带）。 */
          sessionsToDelete: selection.totals?.sessionsToDelete ?? selection.candidates.length,
          bytesToDelete: selection.totals?.bytesToDelete
            ?? selection.candidates.reduce((sum, s) => sum + s.bytes, 0),
          summary: describeSelection(selection),
        },
        archiveSetReadable: inventory.archiveOk,
      },
    }
  })

  /**
   * 保存设置。
   *
   * 三条边界：
   * 1. **不在这里删任何东西**：保存配置就是保存配置。
   * 2. **刚切到定时不会立刻跑**：把 `lastRunAt` 记成"现在"，第一次执行落在一个完整间隔之后。
   * 3. 保存时顺手**解除暂停并清零失败计数**：人已经看过这一页并做了选择。
   */
  const saveSettings = guard('saveSettings', async (request) => {
    const patch = {}
    for (const key of ['retentionTier', 'trigger', 'checkIntervalDays', 'ageBasis', 'cleanTempFiles', 'cleanOrphanTempFiles']) {
      if (request?.[key] !== undefined) patch[key] = request[key]
    }
    const next = await writeSettings(dshHome, patch, configDefaults)

    const now = Date.now()
    const state = await readScheduleState(dshHome)
    const statePatch = { paused: false, pausedReason: null, consecutiveFailures: 0 }
    if (next.trigger === 'scheduled' && state.lastRunAt <= 0) statePatch.lastRunAt = now
    await writeScheduleState(dshHome, statePatch, now)

    return {
      ok: true,
      value: {
        settings: next,
        retentionLabel: describeRetention(next),
        schedule: await scheduleView(),
        message: next.retentionTier === 'off'
          ? '已保存：**不自动删除**。只会列清单，删不删由你按按钮决定。'
          : `已保存：${describeRetention(next)}。` +
            (next.trigger === 'scheduled'
              ? '触发方式：定时（每天最多跑一次）；第一次执行在一个完整间隔之后，不会立刻删。'
              : '触发方式：手动（只有你按按钮时才会删）。'),
      },
    }
  })

  /**
   * 清理：`apply: true` 才真的搬；否则只出计划。
   *
   * `only` 是界面勾选的 id（强制删除走这条），`force` 表示"不限已归档"。
   * **两者都不影响活会话与钉住的会话照样被拦。**
   */
  const clean = guard('clean', async (request) => {
    const apply = request?.apply === true
    const force = request?.force === true
    const only = Array.isArray(request?.only) && request.only.length > 0 ? request.only : null

    if (!apply) {
      const inventory = await listSessions(dshHome)
      if (!inventory.ok) return { ok: false, error: { code: 'list-failed', message: inventory.reason } }
      if (!inventory.archiveOk) {
        return { ok: false, error: { code: 'archive-unknown', message: `归档集合读不到：${inventory.reason}` } }
      }
      const settings = await loadSettings(dshHome, configDefaults)
      const probe = makeLivenessProbe(ctx)
      const pool = only === null ? inventory.sessions : inventory.sessions.filter((s) => only.includes(s.id))
      const selection = force
        ? { tier: { label: '强制' }, candidates: pool, skipped: [], truncated: { sessions: 0, bytes: 0 } }
        : selectExpired(pool, { settings, livenessOf: probe, maxSessions: only === null ? undefined : pool.length })
      return {
        ok: true,
        value: {
          applied: false,
          candidates: selection.candidates.map((s) => ({
            id: s.id,
            title: s.title,
            bytes: s.bytes,
            archived: s.archived,
          })),
          bytes: selection.candidates.reduce((sum, s) => sum + s.bytes, 0),
          summary: describeSelection(selection),
          message: `这是计划，还没有动任何东西。确认后按「执行」才会删（删进隔离区，可还原）。`,
        },
      }
    }

    const result = await runCleanup(ctx, { dshHome, defaults: configDefaults, mode: 'manual', only, force })
    if (result.blocked) {
      return { ok: false, error: { code: 'blocked', message: result.blocked } }
    }
    const evidence = result.evidence
    const bytes = evidence.deleted.reduce((sum, record) => sum + (record.bytes ?? 0), 0)
    const tempBytes = evidence.deleted.reduce((sum, record) => sum + (record.temp?.bytes ?? 0), 0)
    return {
      ok: true,
      value: {
        applied: true,
        batchId: evidence.batchId ?? null,
        deleted: evidence.deleted.length,
        failed: evidence.failed.length,
        bytes,
        tempBytes,
        evidenceFile: evidence.evidenceFile ?? null,
        message: `已删 ${evidence.deleted.length} 个会话（${formatBytes(bytes)}）` +
          (evidence.failed.length > 0 ? `，${evidence.failed.length} 个失败` : '') +
          (tempBytes > 0 ? `，连带清掉临时文件 ${formatBytes(tempBytes)}` : '') +
          '。东西在隔离区，可逐字节还原。',
      },
    }
  })

  /** 彻底销毁一批（**不可恢复**）。界面二次确认，这里再要求一次 `confirm`。 */
  const purge = guard('purge', async (request) => {
    if (request?.confirm !== true) {
      return { ok: false, error: { code: 'confirm-required', message: '彻底销毁需要 confirm:true —— 不可恢复。' } }
    }
    const result = await purgeBatch(dshHome, request?.batch)
    if (!result.ok) return { ok: false, error: { code: 'purge-failed', message: result.error } }
    return {
      ok: true,
      value: {
        batch: request.batch,
        files: result.files,
        bytes: result.bytes,
        message: `已彻底销毁批次 ${request.batch}（${result.files} 个文件 / ${formatBytes(result.bytes)}），不可恢复。`,
      },
    }
  })

  /** 最近几轮证据。 */
  const evidence = guard('evidence', async (request) => {
    if (typeof request?.file === 'string' && request.file !== '') {
      const payload = await readEvidence(dshHome, request.file)
      if (payload === null) return { ok: false, error: { code: 'not-found', message: `找不到证据：${request.file}` } }
      return { ok: true, value: { file: request.file, payload } }
    }
    return { ok: true, value: { list: await listEvidence(dshHome, 20) } }
  })

  // **交给网关的必须是裸值，不是信封。** 见文件头「两个不能省的约束」。
  // 内部逻辑照旧返回 `{ok,value}` / `{ok:false,error}`，这里统一剥一层：
  // 成功交 `value`，失败 throw 一个带 `code` 的 Error（信封由网关加）。
  const bare = (fn) => async (...args) => {
    const result = await fn(...args)
    if (result && result.ok === true) return jsonSafe(result.value)
    if (result && result.ok === false) {
      const failure = new Error(String(result.error?.message ?? '操作失败'))
      failure.code = String(result.error?.code ?? 'failed')
      throw failure
    }
    return jsonSafe(result)
  }

  return {
    status: bare(status),
    listSessions: bare(listSessionsForUi),
    saveSettings: bare(saveSettings),
    clean: bare(clean),
    purge: bare(purge),
    evidence: bare(evidence),
  }
}

/**
 * 给面板服务挂上 DSH 0.2.x 必需的 `typertRemote` 绑定。
 *
 * ## 为什么必须有这一步
 *
 * DSH 0.2.x 把 Remote 接收方当成一个 Cordis Service 解析，然后要求它带一个
 * `typertRemote` 绑定，其 `service` 字段就是该对象本身、`serviceKey` / `namespace`
 * 指向 Remote 命名空间（`@deepseek-ai/dsh-api-gateway` 的 `validateBinding()`，
 * 在方法执行**之前**调用）。
 *
 * 用 `TypertRemoteService` 生成的服务自带这个绑定；而**把普通对象交给
 * `ctx.reflect.provide()` 什么绑定都没有**，于是每次调用都在方法跑起来前就失败：
 *
 * ```
 * gateway/binding-invalid: typert gateway: sessionGc/listSessions:
 *   Service "sessionGc" has no visible typertRemote binding
 * ```
 *
 * 症状极具误导性：页面渲染正常、按钮都在，只是**所有数据都拿不到**
 * （档位空、清单卡在"读取中…"）。2026-12-03 真机就是这样，照抄 `residue` 的旧写法
 * 踩到的坑（仓库台账里 `residue` 自己那条待办也是这个）。
 *
 * @param {object} service 面板服务对象
 * @param {string} [namespace] Remote 命名空间
 * @returns {object} 同一个对象（已挂绑定）
 */
export function bindPanelService(service, namespace = PANEL_NAMESPACE) {
  if (!service || typeof service !== 'object') throw new TypeError('bindPanelService: service must be an object')
  if (service.typertRemote !== undefined) return service
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: namespace, namespace }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return service
}

/**
 * 注册面板：先声明接口，再把实现挂上去。
 *
 * 用 `ctx.inject(['typert'], ...)` 而不写进插件级 `inject`：`typert` 只在有 Web 界面的 profile 里存在，
 * 没有它就不注册面板，工具照常可用（插件规范 第五节第 2 条）。
 */
export function registerPanel(ctx, { dshHome, configDefaults = {} }) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'session-gc: typert invocations')
    // **必须** bindPanelService：裸 provide 的普通对象没有 typertRemote 绑定，
    // 客户端每次调用都会在方法执行前被网关拒掉（见该函数上方的说明）。
    scope.reflect.provide(PANEL_NAMESPACE, bindPanelService(createPanelService({ dshHome, configDefaults, ctx })))
    ctx.logger?.info?.('session-gc: 设置页服务已挂载（remote.sessionGc）')
  })
}
