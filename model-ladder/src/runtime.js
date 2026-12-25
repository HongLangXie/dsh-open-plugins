/**
 * 运行时状态：渠道状态读取 + 失败拉黑 + "这一轮用了哪条渠道"的记账。
 *
 * 拆自 `index.js`（装配那一半），行为与拆分前逐字一致：
 *   - 渠道状态：`<DSH_HOME>/channel-pack/state.json`（另一台机器上没有它 → 读到 `{}` → 走兜底 provider）；
 *   - 失败拉黑：provider → 失败时间，窗口内选渠道时跳过（不做任何重试、不改写请求）；
 *   - 记账：`agent/error` 按 agent 认；`session/event` 的 turn/end 只有会话，按 id 认。
 *
 * 所有失败一律放行：读不到 state.json 回落到兜底 provider，记账失败不影响请求。
 */
import {
  createChannelReader,
  createFailureBlacklist,
  FAILURE_WINDOW_MS,
  isTransientFailure,
} from './channels.js'
import { sessionIdOf } from './util.js'

export function createRuntime(ctx) {
  const channelReader = createChannelReader()
  // 启动先读一次。`apply` 是同步的，所以不 await：第一次请求会复用同一个 in-flight Promise。
  void channelReader.current()
  const failures = createFailureBlacklist()
  const isBlacklisted = (provider, at) => failures.isBlacklisted(provider, at)
  const providerByAgent = new WeakMap()
  const providerBySession = new Map()

  /** 交给 `resolveTier`/`judgeTier` 的上下文；每次都用当前的缓存状态与时钟。 */
  const channelContext = async () => {
    const channelState = await channelReader.current()
    const now = Date.now()
    try {
      failures.prune(now)
    } catch {
      // 修剪失败不影响选择。
    }
    return { channelState, now, isBlacklisted }
  }

  /** 记下"这个 agent / 这个会话本轮用了哪条渠道"，供失败拉黑时认领。 */
  const rememberProvider = (agent, provider) => {
    try {
      const name = typeof provider === 'string' ? provider.trim() : ''
      if (!name) return
      if (agent && typeof agent === 'object') providerByAgent.set(agent, name)
      const sessionId = sessionIdOf(agent)
      if (!sessionId) return
      const now = Date.now()
      providerBySession.set(sessionId, { provider: name, at: now })
      // 有界：超过 30 分钟的会话记录顺手清掉（Map 不做清理会随会话数一直长）。
      for (const [id, record] of providerBySession) {
        if (now - (record?.at ?? 0) > 30 * 60_000) providerBySession.delete(id)
      }
    } catch {
      // 记账失败不影响请求。
    }
  }

  /** 本轮到底用了哪条渠道：优先按 agent 认，其次按会话 id 认。 */
  const providerOf = (agent, sessionId) => {
    try {
      if (agent && typeof agent === 'object') {
        const direct = providerByAgent.get(agent)
        if (direct) return direct
      }
      const id = sessionId ?? sessionIdOf(agent)
      return id ? providerBySession.get(id)?.provider : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 记一次渠道失败：**只在错误确实像是渠道的临时问题**时才拉黑。
   * 判不出来 / 认不出 provider → 什么都不做（失败一律放行）。
   */
  const noteFailure = (agent, reason, sessionId) => {
    try {
      if (!isTransientFailure(reason)) return
      const provider = providerOf(agent, sessionId)
      if (!provider) return
      failures.fail(provider)
      ctx.logger?.debug?.(
        `model-ladder: 渠道 ${provider} 本轮失败，${Math.round(FAILURE_WINDOW_MS / 60_000)} 分钟内不再优先选它`,
      )
    } catch {
      // 拉黑失败不影响会话。
    }
  }

  /** agent 回收时清掉渠道记账（WeakMap 本来也会回收，这里只是让语义显式）。 */
  const forget = (agent) => {
    try {
      if (agent && typeof agent === 'object') providerByAgent.delete(agent)
      const id = sessionIdOf(agent)
      if (id) providerBySession.delete(id)
    } catch {
      // 释放失败不影响宿主。
    }
  }

  return { channelContext, rememberProvider, noteFailure, forget }
}
