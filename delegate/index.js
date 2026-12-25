/**
 * dsh-plugin-delegate — 强制委派（规模 + 时长 + 并行度）。
 *
 * **它解决的是"说了也不听"**：把"先拆任务、派子智能体"写进系统提示词（插件 `preface` 干的事）
 * 只能提高概率；到某个模型上概率低到没用，而"一律禁掉动手"又会把读一个文件也叫残废。
 *
 * 所以判据是**机械的**，不是纪律，也不是问模型"你觉得这活大吗"：
 *   - 规模：工作区文件数 ≥ `bigFileCount`；
 *   - 时长：本轮已运行 ≥ `longRunMs`（默认 2 分钟）；
 *   - 次数：本轮工具调用 ≥ `longCalls`（默认 24 次）。
 * 任一命中 = "该拆"：
 *   - 一次没派 → 禁 `edit`/`write`；读类超过预算或长活到点，**硬拒一次**并给出具体数字；
 *   - 派了但不够（< `minSubagents`，默认 3）→ 读类**硬拒一次**，要求补齐并发度；
 *   - 派够 → 读放开，改文件仍禁。
 *
 * 判定由 `session/event` 的 `turn/start` 驱动（不阻塞任何步骤），动作落在 `tools.guard`（调用点拒绝）
 * 与作用域内的**静态**解释段（常驻、内容只随配置变——它进 system prompt，
 * 一变就会打断前缀缓存，所以里面不许放随轮次变化的数字）。
 */

import { join, dirname } from 'node:path'

import { createGuard } from './src/guard.js'
import { createFileLog } from './src/file-log.js'
import { registerModeRoutes } from './src/mode-routes.js'
import { createPolicy } from './src/policy.js'
import { createScaleProbe } from './src/scale.js'
import { createSessionModes, isValidSessionId, modesFilePath, normalizeLevel } from './src/session-mode.js'
import { cwdOf, isTopLevel, modeKeyOf, sessionIdOf } from './src/scope.js'
import {
  LEVELS,
  LEVEL_PRESETS,
  defaultNotice,
  normalizeMode,
  normalizeSettings,
  NOTICE_SECTION,
  noticeTextFor,
  settingsForLevel,
  ALWAYS_ALLOW_TOOLS,
  DELEGATE_TOOLS,
  ESCAPE_TOOLS,
  OBSERVE_TOOLS,
} from './src/settings.js'

export const name = 'delegate'

/**
 * 硬依赖 `connection`：界面开关的 `GET/POST /api/delegate.mode` 由它提供。
 *
 * **为什么是硬依赖**（实测，2026-11-17）：软取（`ctx.get('connection')`）从插件自己的作用域看
 * 是否可见，取决于 Cordis 的装配分支——同一个插件热重载两次，一次 60 秒都拿不到、一次立刻拿到
 * （日志里 `放弃等待 connection（已试 120 次）` 与紧随其后的 `路由已注册` 就是这两次）。
 * 拿不到的后果是路由静默缺失、**按钮点了没反应**，而且没有任何报错。
 * restart-button 的路由一直能用，正是因为它声明的就是硬依赖 `inject: ['connection']`。
 *
 * 代价（诚实写下来）：CLI 这类没有 `connection` 的宿主里本插件不再加载——闸门与解释段也一起退场。
 * 那种宿主没有界面，档位只能手改文件，这个功能本来就不可用，所以按"宁可明确不加载，也不要静默半残"处理。
 * 工具与提示词仍然在**每个 agent 自己的作用域**里获取（`agent.ctx.inject([...])`），与这里无关。
 */
export const inject = ['connection']

export function apply(ctx, config = {}) {
  const settings = normalizeSettings(config)
  if (!settings.enabled) {
    ctx.logger?.info?.('delegate: 已关闭（配置 enabled: false）')
    return
  }

  // **会话级档次（默认 off）**：文件里只记"非关闭的会话"；没有记录 = 关。
  // 所有运行时状态（闸门、解释段、解释段正文）都先问它一遍。
  const modesFile = typeof config?.modesFile === 'string' && config.modesFile.trim()
    ? config.modesFile.trim()
    : modesFilePath()
  const modes = createSessionModes({
    file: modesFile,
    logger: ctx.logger,
    now: typeof config?.now === 'function' ? config.now : Date.now,
  })

  // 插件自己的可读日志：宿主 `ctx.logger` 在桌面版只进控制台，用户看不到、排障也读不到。
  // 这里落"路由挂了没 / 谁切了哪一档"两类事实，见 `src/file-log.js` 文件头。
  const fileLog = createFileLog({
    file: typeof config?.logFile === 'string' && config.logFile.trim()
      ? config.logFile.trim()
      : join(dirname(modesFile), 'delegate.log'),
    now: typeof config?.now === 'function' ? config.now : Date.now,
  })
  fileLog('插件已加载（三档 off/speed/rush，默认 off）')

  const probe = createScaleProbe({
    maxEntries: settings.probeMaxEntries,
    ttlMs: settings.probeTtlMs,
  })
  const policy = createPolicy({
    settings,
    probe,
    modes,
    logger: ctx.logger,
    // 时钟可注入：测试假时钟，生产就是 Date.now。
    now: typeof config?.now === 'function' ? config.now : Date.now,
  })
  const guard = createGuard({ settings, policy, logger: ctx.logger, note: fileLog })

  ctx.effect(() => {
    // agent/created 是**串行**事件：回调抛错会让 agent 创建失败，注入的 Fiber 必须 await，
    // 否则首次请求组装可能抢在闸门装好之前。
    const offCreated = ctx.on('agent/created', async ({ agent } = {}) => {
      try {
        await guard.install(agent)
      } catch (error) {
        ctx.logger?.warn?.(`delegate: 安装闸门失败（已忽略，不影响会话）：${describe(error)}`)
      }
    })

    const offDisposed = ctx.on('agent/disposed', ({ agent } = {}) => {
      try {
        guard.uninstall(agent)
        const sessionId = sessionIdOf(agent)
        if (sessionId) policy.forget(sessionId)
      } catch {
        // 释放失败不影响宿主。
      }
    })

    // turn/start 是普通事件（不是 waterfall）：只重算规模、清零计数，绝不阻塞这一轮。
    const offEvent = ctx.on('session/event', (session, event) => {
      try {
        if (event?.type !== 'turn/start') return
        policy.beginTurn({
          sessionId: session?.id ?? session?.header?.id,
          cwd: cwdOf(session),
          turn: event?.data?.turn,
        })
      } catch {
        // 判定失败不影响会话（policy 内部也已兜住）。
      }
    })

    // 界面开关的宿主端路由。硬依赖 `inject: ['connection']` 已保证服务可见，
    // 这里只剩"热重载时上一条路由的 disposer 还没释放"这一个窗口 → 短重试（20 次 × 250ms）。
    // 成功/失败/放弃都写进插件日志（`<DSH_HOME>/delegate/delegate.log`），不靠猜。
    const offRoutes = (() => {
      let dispose
      let timer
      let attempts = 0
      const attempt = () => {
        attempts += 1
        const result = registerModeRoutes(ctx, modes, { logger: ctx.logger, log: fileLog })
        if (typeof result === 'function') {
          dispose = result
          return true
        }
        return false
      }
      if (!attempt()) {
        const tick = () => {
          if (attempt()) return
          if (attempts >= 20) {
            fileLog('放弃注册路由（界面开关不可用；闸门与提示词不受影响，档位仍可按文件手改）')
            return
          }
          timer = setTimeout(tick, 250)
        }
        timer = setTimeout(tick, 250)
      }
      return () => {
        if (timer !== undefined) clearTimeout(timer)
        try {
          dispose?.()
        } catch {
          // 卸载阶段的失败不影响宿主。
        }
      }
    })()

    return () => {
      offCreated?.()
      offDisposed?.()
      offEvent?.()
      try {
        offRoutes?.()
      } catch {
        // 同上。
      }
      guard.disposeAll()
    }
  }, 'delegate: 按会话档次 + 规模/时长收紧工具面')

  const speed = settings.presets.speed
  const rush = settings.presets.rush
  ctx.logger?.info?.(
    `delegate: 已启用（**三档 off / speed(加速) / rush(加急)，默认 off**；` +
    `切换：会话头部按钮、Ctrl+Alt+M 循环、Ctrl+Alt+1/2/3 直选；开关文件 ${modes.file}，当前 ${modes.size()} 个会话非关闭）\n` +
    `  加速：工作区 ≥ ${speed.bigFileCount} 文件 / 单轮 ≥ ${formatMs(speed.longRunMs)} / ≥ ${speed.longCalls} 次调用 → 派 ≥${speed.minSubagents}（一般 ${speed.band[0]}–${speed.band[1]} 片），读预算 ${speed.readBudget}\n` +
    `  加急：工作区 ≥ ${rush.bigFileCount} 文件 / 单轮 ≥ ${formatMs(rush.longRunMs)} / ≥ ${rush.longCalls} 次调用 → 派 ≥${rush.minSubagents}（一般 ${rush.band[0]}–${rush.band[1]} 片），读预算 ${rush.readBudget}\n` +
    `  该拆时禁 ${settings.denyToolsHint}；子智能体不动=${settings.skipSubagents}；逃生舱永远放行 ${ESCAPE_TOOLS.join(' / ')}`,
  )
}

function formatMs(ms) {
  if (!(ms > 0)) return '（时长判据已关）'
  return ms >= 60000 ? `${Math.floor(ms / 60000)} 分钟` : `${Math.floor(ms / 1000)} 秒`
}

function describe(error) {
  return String(error?.message ?? error ?? '未知错误')
}

// 供测试与外部复用（保持单一实现来源）。
export {
  createFileLog,
  createGuard,
  createPolicy,
  createScaleProbe,
  createSessionModes,
  cwdOf,
  defaultNotice,
  isTopLevel,
  isValidSessionId,
  LEVELS,
  LEVEL_PRESETS,
  modeKeyOf,
  modesFilePath,
  normalizeLevel,
  normalizeMode,
  normalizeSettings,
  NOTICE_SECTION,
  noticeTextFor,
  registerModeRoutes,
  sessionIdOf,
  settingsForLevel,
  // 逃生舱与"永远放行"清单：测试与源码审计据此守住"不许隐藏/拒绝委派工具"。
  ALWAYS_ALLOW_TOOLS,
  DELEGATE_TOOLS,
  ESCAPE_TOOLS,
  OBSERVE_TOOLS,
}
