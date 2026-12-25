/**
 * 自动学习：回合里从使用者自己的话里提取方向，直接写进正式记忆。
 *
 * 为什么"直接生效"而不是先进待确认队列（使用者 2026-12-08 定的）：
 * 这些话**本来就是他自己说的**，再让他确认一遍等于把"记忆"变成"又一个没人看的队列"。
 * 只有 **AI 推断出来的**方向才进待确认队列（`memory_propose`）。
 *
 * 三条边界：
 * 1. **只认 `source.kind === 'user'`**——AGENTS.md 注入、工具结果、子智能体的话一律不算。
 * 2. **子智能体不学**——它们只有一件活，学出来的东西是噪音。
 * 3. **绝不抛、绝不阻塞**——学习失败只是"这次没记住"，不许影响会话。
 */
import { extractFromMessage, isUserAuthored, messageText } from './extract.js'
import { findDuplicate } from './consolidate.js'

/**
 * @param {object} options
 * @param {object} options.settings
 * @param {object} options.store
 * @param {object} [options.logger]
 * @returns {{ handle: (session: object, event: object) => void, stats: () => object }}
 */
export function createLearner({ settings, store, logger }) {
  /** 同一个会话里已经处理过的消息 id，防重复学习。 */
  const seen = new Set()
  const counters = { learned: 0, duplicates: 0, rejected: 0, skipped: 0 }

  function handle(session, event) {
    try {
      if (!settings.autoLearn) return
      if (event?.type !== 'user/message') return
      if (!isUserAuthored(event)) return

      const header = session?.header ?? session?.session?.header
      if (header?.origin === 'subagent') return
      if (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0) return

      const messageId = event?.data?.id
      if (typeof messageId === 'string' && messageId) {
        if (seen.has(messageId)) return
        seen.add(messageId)
        // 有界：只记最近 500 条 id，防止长会话把内存撑大。
        if (seen.size > 500) {
          const first = seen.values().next().value
          if (first !== undefined) seen.delete(first)
        }
      }

      const content = messageText(event)
      if (!content.trim()) return

      const memory = store.readMemory()
      const { accepted, rejected } = extractFromMessage(content, memory.entries, {
        threshold: settings.dedupeThreshold,
      })
      counters.rejected += rejected.length
      if (accepted.length === 0) return

      const next = memory.entries.map((entry) => ({ text: entry.text, weight: entry.weight, source: entry.source }))
      let changed = false
      for (const candidate of accepted) {
        const duplicate = candidate.duplicateOf
          ? memory.entries.find((entry) => entry.id === candidate.duplicateOf)
          : findDuplicate(candidate.text, memory.entries, settings.dedupeThreshold)
        if (duplicate) {
          // 说过第二遍 = 这条更重要：提权重，不新增。
          const target = next.find((entry) => entry.text === duplicate.text)
          if (target) {
            target.weight = Math.min(2, (target.weight ?? 1) + 0.1)
            changed = true
          }
          counters.duplicates++
          continue
        }
        next.push({ text: candidate.text, weight: 1, source: 'user' })
        changed = true
        counters.learned++
      }

      if (!changed) return
      const write = store.writeMemory(next, { expectedRevision: memory.revision })
      if (!write.ok) {
        counters.skipped++
        try {
          logger?.warn?.(`engram: 自动学习没写进去（${write.code ?? 'unknown'}）：${write.message ?? ''}`)
        } catch {
          // 日志失败不影响会话。
        }
      }
    } catch (error) {
      counters.skipped++
      try {
        logger?.warn?.(`engram: 自动学习异常（已忽略，不影响会话）：${String(error?.message ?? error)}`)
      } catch {
        // 同上。
      }
    }
  }

  return { handle, stats: () => ({ ...counters }) }
}
