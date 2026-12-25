/**
 * 宿主事件接线：缓存子任务文本、换模型、回收、失败拉黑，一次注册、一次注销。
 *
 * 拆自 `index.js`（装配那一半），五条监听与拆分前逐字一致：
 *   ① `agent/pre-step`（waterfall）：子智能体收到首条 user 消息时，把**任务文本**按 agent 缓存下来。
 *      不能挂在 `agent/created`：那一刻还没收到消息，判不了难度。
 *   ② `agent/request`（waterfall）：**先** `await next()` 拿到宿主解析出的请求配置，
 *      再在它的副本上换 `provider` / `model` / `reasoningEffort`。
 *   ③ `agent/disposed`：清缓存。
 *   ④⑤ `agent/error` / `session/event` 的 `turn/end`：认领本轮渠道，临时的渠道错误就拉黑。
 *
 * 三条不能破的纪律：
 *   - **顶层会话一律不动**：只改 `origin === 'subagent'`（或 `delegationDepth > 0`）的 agent；
 *   - **不改工具参数**：宿主的工具参数是 `deepFreeze` 的，改它只会炸；一切只走请求配置；
 *   - **失败一律放行**：本插件最坏的情况是"什么都不改"，绝不是"让请求失败"。
 *     注意 `next()` 本身**不包** try/catch——下游抛错要原样抛回去，不能被这里吞掉。
 */
import { classify } from './classify.js'
import { applyChoice, isSubagent, resolveTier, textOfMessages } from './ladder.js'
import { describe, safeDispose, sameRoute, sessionIdOf } from './util.js'

export function registerEvents(ctx, { settings, memory, warnOnce, runtime }) {
  const { channelContext, rememberProvider, noteFailure } = runtime

  // ① 缓存子任务文本。`agent/pre-step` 是 waterfall：不接管决定就必须 `next()`，
  //    而且我们只做"记一笔"，所以放在 `step === 1`（新的一轮的第一批消息）。
  const offPreStep = ctx.on('agent/pre-step', (payload, next) => {
    try {
      const { agent, messages, step } = payload ?? {}
      // step 1 = 这一轮的第一批消息（子智能体第一次收到的就是子任务描述）。
      // 只在 step 1 记：后续步骤里流进来的 user 消息是工具上下文/提醒，不是"新任务"。
      if (step === 1 && isSubagent(agent)) {
        const text = textOfMessages(messages)
        // 空文本不覆盖：continuable 子智能体后续可能只收到一句"继续"。
        if (text) memory.remember(agent, text)
      }
    } catch (error) {
      // 判定失败不影响会话：这一轮按"没记住文本"处理（→ 回落档）。
      warnOnce('pre-step-failed', `缓存子任务文本失败（已忽略）：${describe(error)}`)
    }
    // 我们不是决策方：原样把决定交下去。`next()` 抛错是下游的事，不在这里吞。
    return next()
  })

  // ② 换模型。**先 await next()**：拿到宿主的配置（它可能来自 agent 选项、preset 或别的水位）。
  const offRequest = async (payload, next) => {
    // 这一句**故意不包 try/catch**：下游解析失败必须原样抛出去。
    // 吞掉它会让"某个 provider 解析失败"变成"请求静默用了错配置"，比失败难查一百倍。
    const original = await next()
    try {
      if (!settings.enabled) return original
      const agent = payload?.agent
      // 顶层会话一律不动：判不出来就不动（isSubagent 对拿不到头部的情况返回 false）。
      if (!isSubagent(agent)) return original

      const text = memory.recall(agent)
      // 拿不到任务文本时按 `fallbackTier`（默认就是常规档）：判不出来别装懂。
      const verdict = typeof text === 'string' && text
        ? classify({ text }, settings.classify)
        : { tier: settings.fallbackTier, reason: '还没收到子任务文本（agent/pre-step 未到），按回落档处理' }
      // 候选链要用**当前**的渠道状态与拉黑窗口；读盘有 60 秒缓存，不会每个请求都读。
      const choice = resolveTier(settings, verdict.tier, await channelContext())
      if (!choice.applied || !choice.entry) {
        // 两档都被价格闸门拒了：**保持原配置**，不猜、不回退到更贵的模型。
        ctx.logger?.debug?.(`model-ladder: ${choice.reason}`)
        return original
      }
      if (sameRoute(original, choice.entry)) return original
      ctx.logger?.debug?.(`model-ladder: ${verdict.tier} 档 → ${choice.reason}`)
      const applied = applyChoice(original, choice.entry)
      // 记下这条渠道：这一轮若以 error 收尾（限流/5xx），下一次就会跳过它。
      rememberProvider(agent, choice.entry.provider)
      return applied
    } catch (error) {
      // 本插件最坏情况是"什么都不改"，不是"让请求失败"。
      warnOnce('request-failed', `选模型失败（已放行原配置）：${describe(error)}`)
      return original
    }
  }
  const offRequestRegistered = ctx.on('agent/request', offRequest)

  // ③ agent 回收时清掉缓存（WeakMap 本来也会回收，这里只是让语义显式）。
  const offDisposed = ctx.on('agent/disposed', ({ agent } = {}) => {
    try {
      memory.forget(agent)
      runtime.forget(agent)
    } catch {
      // 释放失败不影响宿主。
    }
  })

  // ④ 失败拉黑①：`agent/error` 直接带 agent，是认"这轮用了哪条渠道"最可靠的一条路。
  //    payload 形状：`{ agent, error, turn?, step? }`（宿主 scope-filtered 派发会补上 agent）。
  const offAgentError = ctx.on('agent/error', (payload = {}) => {
    noteFailure(payload?.agent, { kind: 'error', error: payload?.error })
  })

  // ⑤ 失败拉黑②：`turn/end` 的 `reason.kind === 'error'`（形状 `{ turn, reason }`，
  //    走 `session/event`，只有 session 没有 agent —— 所以按会话 id 认领渠道）。
  const offSessionEvent = ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'turn/end') return
      noteFailure(undefined, event?.data?.reason, sessionIdOf(session))
    } catch {
      // 事件形状不对就放行。
    }
  })

  return () => {
    safeDispose(offPreStep)
    safeDispose(offRequestRegistered)
    safeDispose(offDisposed)
    safeDispose(offAgentError)
    safeDispose(offSessionEvent)
  }
}
