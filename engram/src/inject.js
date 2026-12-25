/**
 * 系统提示词段：把记忆摘要挂进每个请求。
 *
 * 为什么走 `ctx.systemPrompt.section()` 而不是往会话里塞消息：
 *   - **位置最硬**——进的是每个请求的系统提示词，不是历史里的一条 user 消息；
 *   - **不依赖时机**——不需要"赶在第一轮之前注入"（`followup` 只能进下一轮，
 *     单轮会话等于从没被读到，这是 charter 那条路的已知缺口）；
 *   - **改完即生效**——`text` 是函数，每次组装求值，改 `memory.md` 下一步就带上。
 *
 * 两条铁律：
 * 1. **绝不抛**——`section.text()` 抛异常会让整份系统提示词组装失败，等于打死每个请求。
 * 2. **绝不阻塞**——`text()` 在组装时同步调用，所以只做同步读 + mtime 缓存。
 */
import fs from 'node:fs'

import { renderSection } from './budget.js'

/**
 * 这个 agent 是不是被派出来的子智能体。
 *
 * 判据来自会话头：`origin: 'subagent'` 或 `delegationDepth > 0`。
 * 两个都试，是因为头部字段随版本演进，单靠一个会在某次升级后静默失效。
 * 拿不到头部时按"不是子智能体"处理——宁可给顶层多注入一次，也不要整段消失。
 *
 * @param {object | undefined} agent
 * @returns {boolean}
 */
export function isDelegated(agent) {
  const header = agent?.session?.header ?? agent?.header
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  const depth = header.delegationDepth
  return typeof depth === 'number' && Number.isFinite(depth) && depth > 0
}

/**
 * 读 preface 的常设指令正文（只在 `takeoverPreface: true` 时用）。
 *
 * 读不到就返回空串——接管失败时宁可少一段，也不要让组装失败。
 *
 * @param {string} file
 * @param {object} [io]
 * @returns {string}
 */
export function readPreface(file, io) {
  const disk = io ?? fs
  try {
    const text = disk.readFileSync(file, 'utf8')
    return String(text ?? '').replace(/\r\n?/g, '\n').trim()
  } catch {
    return ''
  }
}

/**
 * 造 `section.text` 函数。
 *
 * @param {object} options
 * @param {object} options.settings
 * @param {() => { entries: Array<object>, ok: boolean }} options.readMemory
 * @param {() => { entries: Array<object> }} options.readPending
 * @param {object} [options.io]
 * @returns {(context?: object) => string}
 */
export function createSectionText({ settings, readMemory, readPending, io }) {
  /** 上一版成功渲染的文本：读盘失败时沿用它，而不是让记忆整段消失。 */
  let lastGood = ''
  let prefaceCache = null

  return function sectionText(context) {
    try {
      if (settings.skipSubagents !== false && isDelegated(context?.agent)) return ''

      let prefaceText = ''
      if (settings.takeoverPreface) {
        if (prefaceCache === null) prefaceCache = readPreface(settings.prefaceFile, io)
        prefaceText = prefaceCache
      }

      const memory = readMemory()
      const pending = readPending()
      const text = renderSection({
        entries: memory.entries,
        pendingCount: pending.entries.length,
        settings,
        prefaceText,
      })

      if (memory.ok) lastGood = text
      // 读盘失败且这一版渲染为空 → 沿用上一版，避免"记忆突然全没了"。
      if (!memory.ok && !text && lastGood) return lastGood
      return text
    } catch {
      // 组装期任何意外都不许冒出去：宁可不注入，也不能让请求失败。
      return lastGood
    }
  }
}
