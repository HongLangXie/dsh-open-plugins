/**
 * 设置页，宿主半边：把「当前设置 + 调度状态 + 下一次该不该跑」交给客户端，并接受保存。
 *
 * 机制与 `residue` / `sentinel` 相同（两者都真机验过）：
 *   host:   ctx.typert.register({ package, face:'host', invocations, model })
 *           ctx.reflect.provide('guardCheck', service)
 *   client: ctx.remote.$mount(REMOTE)，然后 ctx.inject(['remote.guardCheck'])
 *
 * 本文件里 `panelInvocations()` 与 `client.js` 的 `REMOTE.descriptors` **必须一一对应**
 * （id / service / namespace / method / 参数名）。改一侧就要改另一侧，否则页面能渲染但按钮
 * 静默无效。
 */
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { normalizeSettings, readSettings, settingsFile, writeSettings } from './settings.js'
import { readState } from './state.js'
import { planRun } from './plan.js'
import { readExemptions } from './exempt.js'
import { readRuntimeVersion, planCompat, readJson, readPluginManifest } from './compat.js'
import { listVersionMismatches, setVersionMismatch, readActiveExemptions, probeVerdictsFor } from './managed.js'
import { preflightUpdate } from './preflight.js'

/** Remote 命名空间：`client.js` 里那个 NS 必须等于它。 */
export const PANEL_NAMESPACE = 'guardCheck'

/** 包名：每个描述符 id 的前缀。 */
export const PANEL_PACKAGE = 'dsh-plugin-guard-check'

/**
 * 给交给 `ctx.reflect.provide()` 的普通对象补上 Remote 绑定。
 *
 * DSH 0.2.x 解析 Remote 接收端时要求它带 `typertRemote` 绑定（service / serviceKey /
 * namespace），否则每次调用在方法执行**之前**就被网关判 `gateway/binding-invalid`：
 * 页面渲染正常、按钮点了没反应、宿主也不会收到任何调用。生成式服务由
 * `TypertRemoteService` 自动带上，手写服务必须自己补。
 *
 * @param {object} service 将交给 reflect.provide 的对象
 * @param {string} [namespace]
 * @returns {object} 同一个对象，已带上绑定
 */
export function bindPanelService(service, namespace = PANEL_NAMESPACE) {
  if (!service || typeof service !== 'object') throw new TypeError('bindPanelService: service 必须是对象')
  if (service.typertRemote !== undefined) return service
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: namespace, namespace }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return service
}

/** 宿主侧调用描述符，与 `client.js` 的 `REMOTE.descriptors` 一一对应。 */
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
  return Object.freeze([descriptor('status', ['request']), descriptor('save', ['request']), descriptor('mismatch', ['request']), descriptor('mismatch_set', ['request']), descriptor('preflight', ['request'])])
}

/**
 * 「更新与填补」这组字段。
 *
 * 默认值、档位与区间都在 `settings.js` 的归一化里（那一份归别人维护）；本文件**不复制一套**，
 * 只负责两件事：让它们进得了保存白名单，以及落盘前按 `normalizeSettings()` 的口径夹一遍。
 * 页面另有一份兜底（client.js 的 `U`），所以宿主暂时没给这些键时页面也读得到默认值。
 */
export const UPDATE_FIELDS = Object.freeze([
  'autoUpdate',
  'updateScope',
  'staleDays',
  'autoReplace',
  'maxUpdates',
  'maxReplacements',
  'retryAfterDays',
])

/** 可写字段（其余一律忽略，避免页面把不相干的东西带进来）。 */
export const EDITABLE_FIELDS = Object.freeze([
  'mode',
  'hour',
  'weekday',
  'archive',
  'delaySeconds',
  'waitMinutes',
  ...UPDATE_FIELDS,
])

/** 只把「更新与填补」这组字段从归一化结果里抄出来（归一化不认识它们时一个都不抄）。 */
function pickUpdateFields(settings) {
  const out = {}
  for (const field of UPDATE_FIELDS) {
    if (settings && settings[field] !== undefined) out[field] = settings[field]
  }
  return out
}

/** 只把可写字段抄出来。 */
function pickEdits(request) {
  const out = {}
  for (const field of EDITABLE_FIELDS) {
    if (request && request[field] !== undefined && request[field] !== null) out[field] = request[field]
  }
  return out
}

/**
 * 组装面板服务。每个方法都返回信封 `{ok:true,value}` / `{ok:false,error:{code,message}}`——
 * 客户端只认这个形状，异常绝不允许穿过边界（那会显示成"未知错误"）。
 *
 * @param {{dshHome: string, patchSettings?: object, now?: () => Date}} deps
 */
export function createPanelService({ dshHome, patchSettings = {}, now = () => new Date(), ctx = null, profileDir = null } = {}) {
  const guard = (code, run) => async (...args) => {
    try {
      return await run(...args)
    } catch (error) {
      return { ok: false, error: { code: `${code}-failed`, message: String(error?.message ?? error) } }
    }
  }
  const cache = { ledger: { version: 1, items: {} } }
  const refreshLedger = async () => { cache.ledger = await readExemptions(dshHome); return cache.ledger }
  const profileDirOf = () => profileDir ?? (typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR.trim()
    ? process.env.DSH_PROFILE_DIR.trim()
    : path.join(dshHome, 'profiles', process.env.DSH_PROFILE || 'desktop'))

  /** 只读：设置 + 状态 + 现在该不该跑。 */
  // 方法名用 `status` 而不是 `read`：`read` 太容易和宿主/网关自己的同名成员撞上，
  // 撞上时的症状是"调用能进但拿回来的东西不是自己那个"（2026-11-03 真机踩过）。
  const status = guard('status', async () => {
    const disk = await readSettings(dshHome)
    const settings = normalizeSettings({ disk, patch: patchSettings })
    const state = await readState(dshHome)
    const plan = planRun({ settings, state, now: now() })
    return {
      ok: true,
      value: {
        settings,
        state: {
          lastRunAt: state.lastRunAt ?? null,
          lastSessionId: state.lastSessionId ?? null,
          consecutiveFailures: Number(state.consecutiveFailures ?? 0),
          paused: state.paused === true,
          pausedReason: state.pausedReason ?? null,
          lastError: state.lastError ?? null,
        },
        plan: { due: plan.due === true, reason: String(plan.reason ?? '') },
        settingsFile: settingsFile(dshHome),
        nowIso: now().toISOString(),
      },
    }
  })

  /** 保存：只认白名单字段，落盘后回读一次，页面显示的就是真落盘的那份。 */
  const save = guard('save', async (request) => {
    const edits = pickEdits(request)
    if (Object.keys(edits).length === 0) {
      return { ok: false, error: { code: 'empty-edit', message: '没有需要保存的字段' } }
    }
    const disk = await readSettings(dshHome)
    const merged = { ...disk, ...edits }
    // 落盘前按 settings.js 的口径夹一遍「更新与填补」：越界数字（例如 999 天）、非法档位
    // 不该真写进设置文件；区间与默认值只在 settings.js 里定义一份，本文件不复制。
    Object.assign(merged, pickUpdateFields(normalizeSettings({ disk: merged })))
    await writeSettings(dshHome, merged)
    const settings = normalizeSettings({ disk: merged, patch: patchSettings })
    return { ok: true, value: { saved: true, settings } }
  })

  /** 版本不一致插件管理：只列「版本不符合当前 DSH 运行时」的已装插件（版本符合的自动不在列表里）。 */
  const mismatch = guard('mismatch', async () => {
    const pdir = profileDirOf()
    const runtimeVersion = readRuntimeVersion()
    if (!runtimeVersion) return { ok: false, error: { code: 'no-runtime', message: '读不到当前 DSH 版本' } }
    const pm = ctx?.get?.('pluginManager') ?? null
    const pkg = await readJson(path.join(pdir, 'package.json'))
    if (!pkg) return { ok: false, error: { code: 'no-profile', message: '读不到 profile 的 package.json' } }
    const exemptions = await readActiveExemptions({ pm, profileDir: pdir })
    const manifests = {}
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      const m = await readPluginManifest(pdir, name)
      if (m) manifests[name] = m
    }
    const probeVerdicts = await probeVerdictsFor({ profileDir: pdir, manifests })
    cache.ledger = await refreshLedger()
    const items = await listVersionMismatches({ profileDir: pdir, runtimeVersion, exemptions, ledger: cache.ledger, probeVerdicts })
    return { ok: true, value: { runtimeVersion, items } }
  })

  /** 手动启用 / 关闭一个版本不一致的插件（宿主原生精确版本豁免 + bundle 开关）。 */
  const mismatch_set = guard('mismatch_set', async (request) => {
    const pdir = profileDirOf()
    const runtimeVersion = readRuntimeVersion()
    if (!runtimeVersion) return { ok: false, error: { code: 'no-runtime', message: '读不到当前 DSH 版本' } }
    const name = typeof request?.name === 'string' ? request.name.trim() : ''
    if (!name) return { ok: false, error: { code: 'bad-request', message: '缺少插件名 name' } }
    const enabled = request?.enabled === true
    // 人工点「启用/关闭」：清隔离、记台账、精确版本豁免、bundle 开关都在 setVersionMismatch 里一并做。
    const result = await setVersionMismatch({ ctx, dshHome, profileDir: pdir, runtimeVersion, name, enabled, now: now() })
    if (!result.ok) return { ok: false, error: { code: 'set-failed', message: result.error ?? '设置失败' } }
    cache.ledger = await refreshLedger()
    return { ok: true, value: result }
  })

  /**
   * DSH 更新前预检（只读）：列出按 manifest 声明不满足目标版本的已装插件，区分已启用/已关闭。
   * `targetVersion` 是更新提示给的版本（可缺省，此时靠 `channel` 查 Desktop feed）；`channel` 给了就一并查最新版。
   */
  const preflight = guard('preflight', async (request) => {
    const targetVersion = typeof request?.targetVersion === 'string' ? request.targetVersion.trim() : ''
    const channel = typeof request?.channel === 'string' ? request.channel.trim() : ''
    if (!targetVersion && !channel) return { ok: false, error: { code: 'bad-request', message: '缺少目标 DSH 版本 targetVersion（或更新通道 channel）' } }
    const result = await preflightUpdate({ profileDir: profileDirOf(), targetVersion, channel, currentVersion: readRuntimeVersion() })
    if (!result.ok) return { ok: false, error: { code: result.code ?? 'preflight-failed', message: result.error ?? '预检失败' } }
    return { ok: true, value: result }
  })

  return { status, save, mismatch, mismatch_set, preflight }
}

/** 注册设置页：先声明接口，再提供实现。`typert` 是可选依赖（只有带 Web UI 的 profile 才有）。 */
export function registerPanel(ctx, { dshHome, patchSettings = {}, now, profileDir = null } = {}) {
  let scopedCtx = ctx
  ctx.inject(['typert'], (scope) => {
    scopedCtx = scope
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'guard-check: typert invocations')
    scope.reflect.provide(PANEL_NAMESPACE, bindPanelService(createPanelService({ dshHome, patchSettings, now, ctx: scope, profileDir })))
    ctx.logger?.info?.('guard-check: 设置页服务已挂载（remote.guardCheck）')
  })
}
