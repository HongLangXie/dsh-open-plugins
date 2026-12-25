/**
 * 设置页的宿主半边：把 operations 暴露成**客户端能远程调用**的服务。
 *
 * 机制与 同类插件 完全同款（那是本项目已经在真机上验证过的一页）：
 *   宿主：`ctx.typert.register({ package, face:'host', invocations, model })` 声明接口，
 *         `ctx.reflect.provide('residue', service)` 把实现挂上去；
 *   客户端：`ctx.remote.$mount(REMOTE)` 后 `ctx.inject(['remote.residue'])` 拿到它。
 *
 * 两侧描述符必须**一一对应**（id / service / namespace / method / 参数名）：**改一边必须同时改另一边**。
 *
 * 这一页的动作，危险程度是递增的，界面上的确认强度也必须跟着递增：
 *   status（只读） < saveSchedule（只改"什么时候清"） < clean（搬进隔离区，可还原） < restore（搬回去） < purge（**不可恢复**）
 */
import { applyCleanup, getAudit, listQuarantine, planCleanup, purgeQuarantine, restoreQuarantine } from './operations.js'
import { describeSchedule, readScheduleState, writeScheduleState } from './schedule.js'
import { loadSettings, writeSettings } from './settings.js'

/** 远程命名空间：客户端 `client.js` 里的 NS 必须与它一致。 */
export const PANEL_NAMESPACE = 'residue'

/** 包名：描述符 id 的前缀。 */
export const PANEL_PACKAGE = 'dsh-plugin-residue'

/** 界面上最多列这么多条审计项（真机上一次能扫出 250+ 条，全塞进去会把页面拖住）。 */
const MAX_ITEMS = 80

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
    descriptor('saveSchedule', ['request']),
    descriptor('clean', ['request']),
    descriptor('restore', ['request']),
    descriptor('purge', ['request']),
  ])
}

/** 把审计结果裁成界面上要用的形状（只留需要的字段，别把 250 条原样塞过去）。 */
function viewOf(audit) {
  const items = (audit.items ?? []).slice(0, MAX_ITEMS).map((item) => ({
    kind: item.kind,
    tier: item.tier,
    label: item.label,
    detail: item.detail ?? '',
    bytes: item.bytes ?? 0,
    count: item.targets?.length ?? 1,
    path: item.path ?? null,
  }))
  return {
    counts: audit.counts ?? { safe: 0, confirm: 0 },
    summary: audit.summary ?? null,
    items,
    truncated: (audit.items?.length ?? 0) - items.length,
    quarantine: audit.quarantine ?? { batches: 0, bytes: 0, files: 0 },
    home: audit.home ?? null,
    generatedAt: audit.generatedAt ?? null,
  }
}

/**
 * 造面板服务对象。所有方法返回**信封**：`{ok:true,value}` 或 `{ok:false,error}`。
 * 客户端 `unwrap()` 只认这个形状，所以**不许**直接抛异常过去（抛了那边只会看到"未知错误"）。
 */
export function createPanelService({ dshHome, configDefaults = {} }) {
  /** 每个动作都套一层 guard：把意外折成信封，别让界面看到"未知错误"。 */
  const guard = (code, run) => async (...args) => {
    try {
      return await run(...args)
    } catch (error) {
      return { ok: false, error: { code: `${code}-failed`, message: String(error?.message ?? error) } }
    }
  }

  /** 定时清理的概况（界面要显示"什么时候清、上次清了什么"）。 */
  const scheduleView = async () => describeSchedule({
    dshHome,
    settings: await loadSettings(dshHome, configDefaults),
    state: await readScheduleState(dshHome),
  })

  const status = guard('status', async () => {
    const audit = await getAudit(dshHome)
    if (!audit.ok) return audit
    const batches = await listQuarantine(dshHome)
    return {
      ok: true,
      value: {
        ...viewOf(audit.value),
        schedule: await scheduleView(),
        batches: batches.ok ? batches.value.batches.map((batch) => ({
          id: batch.id,
          createdAt: batch.createdAt,
          note: batch.note ?? null,
          count: batch.totals?.count ?? null,
          bytes: batch.totals?.bytes ?? null,
          known: batch.totals !== null,
        })) : [],
      },
    }
  })

  /**
   * 保存"清理触发方式"（手动 / 定时 + 间隔档位）。
   *
   * 三条边界上的规矩：
   * 1. **不在这里清理任何东西**：保存配置就是保存配置，真正动手是定时器的事（人按按钮走 `clean`）；
   * 2. **刚打开定时清理时不会立刻清**：把 `lastRunAt` 记成"现在"，于是第一次执行落在一个完整间隔之后
   *    ——"刚打开就清"是最容易让人意外的行为（`planScheduledCleanup` 的 `never-run` 规则）；
   * 3. 保存时顺手**解除暂停并清零失败计数**：人已经看过这一页并做了选择，没有理由继续停着。
   */
  const saveSchedule = guard('saveSchedule', async (request) => {
    const patch = {}
    if (request?.cleanTrigger !== undefined) {
      patch.cleanTrigger = request.cleanTrigger === 'scheduled' ? 'scheduled' : 'manual'
    }
    if (request?.cleanIntervalDays !== undefined) patch.cleanIntervalDays = request.cleanIntervalDays
    const next = await writeSettings(dshHome, patch)

    const now = Date.now()
    const state = await readScheduleState(dshHome)
    const statePatch = { paused: false, pausedReason: null, consecutiveFailures: 0 }
    if (next.cleanTrigger === 'scheduled' && state.lastRunAt <= 0) statePatch.lastRunAt = now
    await writeScheduleState(dshHome, statePatch, now)

    const schedule = await scheduleView()
    return {
      ok: true,
      value: {
        trigger: schedule.trigger,
        intervalDays: schedule.intervalDays,
        message: next.cleanTrigger === 'scheduled'
          ? `已保存：**定时清理**，每 ${next.cleanIntervalDays} 天一次。只清"安全"档、每次最多 ${schedule.maxTargetsPerRun} 个路径 / 每次总量最多 ${Math.round(schedule.maxBytesPerRun / 1024 / 1024)} MB，清理 = 搬进隔离区（可逐字节还原）。第一次执行在 ${schedule.nextDueAt ?? '一个完整间隔之后'}。`
          : '已保存：**手动清理**（只有你按「清理安全档」时才会清）。',
      },
    }
  })

  /** 清理：带 `apply: true` 才真的搬；否则只出计划（界面靠这个做"先看再按"）。 */
  const clean = guard('clean', async (request) => {
    const selection = {
      apply: request?.apply === true,
      kinds: Array.isArray(request?.kinds) ? request.kinds : undefined,
      targets: Array.isArray(request?.targets) ? request.targets : undefined,
      note: typeof request?.note === 'string' ? request.note : undefined,
    }
    if (!selection.apply) {
      const plan = await planCleanup(dshHome, selection)
      if (!plan.ok) return plan
      return {
        ok: true,
        value: {
          applied: false,
          items: plan.value.items,
          targets: plan.value.targets,
          bytes: plan.value.bytes,
          unmatched: plan.value.unmatched,
          message: plan.value.items
            ? `将要搬进隔离区 ${plan.value.items} 项（共 ${plan.value.targets} 个路径）。这是计划，还没有动任何东西。`
            : '按这个范围没有找到可清的东西。',
        },
      }
    }
    const result = await applyCleanup(dshHome, selection)
    if (!result.ok) return result
    return {
      ok: true,
      value: {
        applied: true,
        batch: result.value.batch,
        moved: result.value.moved,
        bytes: result.value.bytes,
        skipped: result.value.skipped?.length ?? 0,
        message: `已搬进隔离区（批次 ${result.value.batch}）：${result.value.moved} 项。要还原就在下面的批次列表里点「还原」——数据一个字节都没丢。`,
      },
    }
  })

  /** 还原一个批次（逐字节校验后搬回原位）。 */
  const restore = guard('restore', async (request) => {
    const result = await restoreQuarantine(dshHome, request?.batch, { apply: true, force: request?.force === true })
    if (!result.ok) return result
    const value = result.value
    return {
      ok: true,
      value: {
        batch: value.batch,
        restored: value.restored?.length ?? 0,
        failed: value.failed?.length ?? 0,
        message: value.failed?.length
          ? `还原 ${value.restored.length} 项，${value.failed.length} 项没还原（原样留在隔离区里，数据没丢）：\n${value.failed.map((item) => `${item.originalPath} → ${item.reason}`).join('\n')}`
          : `还原完成：${value.restored.length} 项已逐字节校验后搬回原位。`,
      },
    }
  })

  /** 彻底清空（**不可恢复**）。界面必须做二次确认，这里再要求一次 `confirm`。 */
  const purge = guard('purge', async (request) => {
    const result = await purgeQuarantine(dshHome, request?.batch, { apply: true, confirm: request?.confirm === true })
    if (!result.ok) return result
    return { ok: true, value: { batch: result.value.id, message: result.value.message } }
  })

  return { status, saveSchedule, clean, restore, purge }
}

/**
 * 注册面板：先声明接口，再把实现挂上去。
 *
 * 用 `ctx.inject(['typert'], ...)` 而不写进插件级 `inject`：`typert` 只在有 Web 界面的 profile 里存在，
 * 而审计功能本身不依赖界面——没有它就不注册面板，工具照常可用（插件规范 第五节第 2 条）。
 */
export function registerPanel(ctx, { dshHome, configDefaults = {} }) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'residue: typert invocations')
    scope.reflect.provide(PANEL_NAMESPACE, createPanelService({ dshHome, configDefaults }))
    ctx.logger?.info?.('residue: 设置页服务已挂载（remote.residue）')
  })
}
