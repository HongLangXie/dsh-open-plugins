/**
 * dsh-plugin-guard-check — 宿主半边入口。
 *
 * 使用者要的是：**开机（或每日 / 每周）自动起一个独立会话做自检，跑完自动归档**，
 * 频率可配。
 *
 * 它本身不判断安不安全——那套判据在仓库的 `tools/plugin-guard.mjs` 里（比对版本/文件/指纹/
 * 外呼域名、探针入口与本地状态）。这个插件只负责「什么时候跑、在哪个会话里跑、跑完怎么收尾」：
 *
 *   1. 到点判据是纯函数（`src/plan.js`），时间/设置/状态全当参数 → 好测、不靠定时器；
 *   2. 真跑时先执行 guard 命令（不花模型 token），再把结果投进**新会话**让模型只用几行说结论；
 *   3. 会话跑完调 `workspaceController.archiveSession` 归档（宿主原生能力，不是删除）；
 *   4. 有界：一次只跑一个、失败不紧贴重试、连错 3 次暂停等人处理。
 *
 * 零依赖、免构建：源码即产物。
 */
import { resolveDshHome } from './src/home.js'
import { normalizeSettings, readSettings } from './src/settings.js'
import { readState, writeState } from './src/state.js'
import { afterFailure } from './src/plan.js'
import { runOnce } from './src/runner.js'
import { registerTools } from './src/tools.js'
import { registerPanel } from './src/panel.js'

export const name = 'guard-check'

/** 只有 tools 是硬依赖（要注册工具）；会话/工作区服务全是软依赖，缺了只报人话失败。 */
export const inject = ['tools']

/** 多久看一眼「到点没有」。真正的时间门在 plan.js，这里只决定延迟上限。 */
const TICK_MS = 60_000

/** 同一个 DSH_HOME 只许有一份调度（HMR 重跑 apply 时先停旧的）。 */
const REGISTRY = globalThis.__dshGuardCheckRegistry ?? (globalThis.__dshGuardCheckRegistry = new Map())

/**
 * 起调度。判据每个 tick 现读设置，所以设置页改完最迟一个 tick 生效。
 * @param {object} ctx 宿主 ctx
 * @param {{dshHome: string, patchSettings: object, logger?: object, ctx?: object}} options
 */
export function startScheduler(ctx, { dshHome, patchSettings = {}, logger = null, ctx: given = null } = {}) {
  const previous = REGISTRY.get(dshHome)
  if (previous && typeof previous.stop === 'function') previous.stop()

  let stopped = false
  let running = false

  const handle = {
    isStopped: () => stopped,
    stop() {
      if (stopped) return
      stopped = true
      clearTimeout(bootTimer)
      clearInterval(ticker)
      if (REGISTRY.get(dshHome) === handle) REGISTRY.delete(dshHome)
    },
  }
  REGISTRY.set(dshHome, handle)

  async function tick(label) {
    if (stopped || running) return
    running = true
    try {
      const disk = await readSettings(dshHome)
      const settings = normalizeSettings({ disk, patch: patchSettings })
      const result = await runOnce({ ctx: given ?? ctx, dshHome, patchSettings })
      if (result.ran) logger?.info?.(`guard-check: ${label} 已跑，会话 ${result.sessionId}`)
      else logger?.info?.(`guard-check: ${label} 未跑（${result.reason}）`)
      void settings
    } catch (error) {
      const state = await readState(dshHome)
      await writeState(dshHome, afterFailure({ state, error: String(error?.message ?? error), now: new Date() })).catch(() => {})
      logger?.warn?.(`guard-check: ${label} 失败：${error?.message ?? error}`)
    } finally {
      running = false
    }
  }

  const delayMs = Math.max(10, normalizeSettings({ patch: patchSettings }).delaySeconds) * 1000
  const bootTimer = setTimeout(() => {
    void tick('开机自检')
  }, delayMs)
  bootTimer.unref?.()

  const ticker = setInterval(() => {
    void tick('周期检查')
  }, TICK_MS)
  ticker.unref?.()

  ctx.effect?.(() => () => handle.stop(), 'guard-check: 自检调度定时器')
  return handle
}

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  registerTools(ctx, { dshHome, patchSettings: config })
  registerPanel(ctx, { dshHome, patchSettings: config })
  startScheduler(ctx, { dshHome, patchSettings: config, logger: ctx.logger, ctx })
  ctx.logger?.info?.(`guard-check: 已注册 guard_check 工具、设置页与自检调度（DSH_HOME=${dshHome}）`)
}
