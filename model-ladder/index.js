/**
 * dsh-plugin-model-ladder — 子智能体按任务难度选模型。
 *
 * 要解决的问题（需求）：**优先使用最新版 DeepSeek Flash；没有时使用便宜或免费的，不使用贵的。**
 * 一个贵模型被派去"改个变量名"，钱就白花了；反过来，一个免费模型被派去"跨三个子系统找根因"，
 * 它会一本正经地给出错的答案。所以判定必须是**机械的**（文本长度 + 关键词 + 工具调用次数），
 * 不能靠自觉，也不能问模型"你觉得这活难吗"。
 *
 * 接线只有两处（宿主已核实）：
 *   1. `agent/pre-step`（waterfall）：子智能体收到首条 user 消息时，把**任务文本**按 agent 缓存下来。
 *      不能挂在 `agent/created`：那一刻还没收到消息，判不了难度。
 *   2. `agent/request`（waterfall）：**先** `await next()` 拿到宿主解析出的请求配置，
 *      再在它的副本上换 `provider` / `model` / `reasoningEffort`。
 *
 * 三条不能破的纪律：
 *   - **顶层会话一律不动**：只改 `origin === 'subagent'`（或 `delegationDepth > 0`）的 agent；
 *   - **不改工具参数**：宿主的工具参数是 `deepFreeze` 的，改它只会炸；一切只走请求配置；
 *   - **失败一律放行**：本插件最坏的情况是"什么都不改"，绝不是"让请求失败"。
 *     注意 `next()` 本身**不包** try/catch——下游抛错要原样抛回去，不能被这里吞掉。
 *
 * 另外两样东西：只读工具 `model_ladder`（五档表 + 价格 + 本次判定，给模型自查、也给人核对），
 * 以及一段**纯静态**的系统提示词（不许有随轮次变化的数字，也不许写价格：价格会变，写死就是假话）。
 *
 * 第四件事：**按实际情况挑渠道**（需求是按实际情况决定先用哪个渠道，不可用时再用下一个）。
 *   - 启动读一次 `<DSH_HOME>/channel-pack/state.json`，之后每 60 秒最多重读一次；
 *   - `resolveTier(settings, tier, { channelState, now, isBlacklisted })` 按候选链挑第一条可用的渠道；
 *   - 本轮用的渠道真出错（限流 / 请求被拒 / 5xx / 额度用尽）就拉黑 10 分钟，下次自动用下一条。
 *   所有与渠道相关的异常一律**放行**：读不到 state.json 就回落到该档的兜底 provider。
 *
 * 本文件只负责**注册与装配**（读配置 → 建运行时 → 挂 effect → 注册工具与提示词段 → 导出）：
 *   - 事件接线：`src/events.js`；渠道状态与失败拉黑：`src/runtime.js`；
 *   - 只读工具：`src/tool.js`；静态提示词段：`src/notice.js`；入口共用小工具：`src/util.js`；
 *   - 档位判定与闸门：`src/ladder.js` + `src/gate.js`；难度判定：`src/classify.js`；配置归一：`src/settings.js`。
 */

import { registerEvents } from './src/events.js'
import { createTaskMemory } from './src/ladder.js'
import { registerNotice } from './src/notice.js'
import { createRuntime } from './src/runtime.js'
import { normalizeSettings } from './src/settings.js'
import { registerTool } from './src/tool.js'
import { safeDispose } from './src/util.js'

export const name = 'model-ladder'

/**
 * 只把 `tools` 声明成硬依赖（工具是交付物里的一块，没有它这个插件没意义）。
 * `systemPrompt` 是**软依赖**：走 `ctx.get('systemPrompt')` 判空——没有它也该继续选模型，
 * 不能因为"注不进一段说明"就让整个插件不加载（插件规范 第五节）。
 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const settings = normalizeSettings(config)
  if (!settings.enabled) {
    ctx.logger?.info?.('model-ladder: 已关闭（配置 enabled: false）')
    return
  }

  const memory = createTaskMemory()
  const warned = new Set()
  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    try {
      ctx.logger?.warn?.(`model-ladder: ${message}`)
    } catch {
      // 日志失败不影响会话。
    }
  }

  // 渠道状态 + 失败拉黑 + "这一轮用了哪条渠道"的记账（`src/runtime.js`）。
  const runtime = createRuntime(ctx)

  // ── 事件接线（全部在本插件的 effect 里注册，卸载时逐条注销）──────────────────
  ctx.effect(
    () => registerEvents(ctx, { settings, memory, warnOnce, runtime }),
    'model-ladder: 子智能体按难度选模型',
  )

  // ── 工具与提示词段 ────────────────────────────────────────────────────────
  ctx.effect(() => {
    const disposeTool = registerTool(ctx, { settings, memory, warnOnce, channelContext: runtime.channelContext })
    const disposeNotice = registerNotice(ctx, { settings, warnOnce })
    return () => {
      safeDispose(disposeTool)
      safeDispose(disposeNotice)
    }
  }, 'model-ladder: 只读工具与静态提示词段')

  ctx.logger?.info?.(
    `model-ladder: 已启用（五档；回落档 ${settings.fallbackTier}；` +
    `价格闸门 $${settings.denyAbove}/百万 token；顶层会话不动；候选链按 state.json 自动挑渠道）`,
  )
}

// 供测试与外部复用（保持单一实现来源）。
export { classify } from './src/classify.js'
export {
  CHANNEL_STATE_REL,
  CHANNEL_STATE_TTL_MS,
  FAILURE_WINDOW_MS,
  createChannelReader,
  createFailureBlacklist,
  describeProvider,
  describeSkipped,
  explainPick,
  isTransientFailure,
  parseChannelState,
  pickChannel,
  readChannelState,
  resolveDshHome,
} from './src/channels.js'
export {
  applyChoice,
  createTaskMemory,
  effortsForRoute,
  isSubagent,
  judgeRoute,
  judgeTier,
  priceForRoute,
  priceKey,
  priceOf,
  resolveTier,
  supportsEffort,
  textOfMessages,
} from './src/ladder.js'
export { normalizeClassify, normalizeEfforts, normalizeLadder, normalizePrices, normalizeSettings, normalizeTier, DEFAULT_EFFORTS, DEFAULT_LADDER, DEFAULT_NOTICE, NOTICE_SECTION, TIER_ORDER } from './src/settings.js'
