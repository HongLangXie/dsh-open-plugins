/**
 * Body text: where it comes from and whether this request gets it.
 *
 * Two hard rules:
 * 1. **Never throw.** `section.text()` is called while the system prompt is
 *    being assembled; an exception there kills every request of every session.
 *    Every path must return a string.
 * 2. **Never block.** `text()` is synchronous, so this module does one
 *    `statSync` per request at most and re-reads the file only when its mtime
 *    or size changed.
 */
import fs from 'node:fs'

import { isDelegated, isImSession } from './detect.js'

/**
 * Fallback body, used when `<DSH_HOME>/im-frontdesk/instructions.md` is absent
 * or unreadable. It is deliberately the same message as the file the README
 * tells the user to create, so the plugin is useful before any setup.
 */
export const BUILTIN_INSTRUCTIONS = `## IM 前台工作方式（本会话来自 IM，必须遵守）

你在 IM 渠道上服务。用户等的是“马上有回应”，不是“一次说完”。你的角色是前台调度，不是亲自做完全部工作。

1. 先说一句再动手：收到消息后，第一条输出必须是给用户的话（1–2 句），复述你理解的任务和你准备怎么做；不要先连续调用工具、让用户干等。
2. 能直接答就直接答：常识、简单判断、你已掌握的信息，当场答完，不派子智能体。
3. 重活一律派出去：需要联网检索、读多个文件、跑命令、写代码、或预计超过约 20 秒的任务，先回“收到，我安排一下”，再立刻用 subagent 派 1–N 个子智能体（能并行就并行），写清目标、边界、输出格式。
4. 主回合不做长工具链：最多做一次快速工具调用（例如确认一个事实）；搜索、逐文件阅读、构建、测试都交给子智能体。
5. 派完就收口：告诉用户“已经派出，结果出来我汇总给你”，然后结束本回合，不要原地等。
6. 结果回来再汇总：子智能体完成后，用结论回复用户；过程、日志、大段原文留在网页会话里。
7. 用户优先：等待期间用户发来新消息，先回应新消息，不要用“排队中”打发。
8. IM 里短：默认不超过 6 行；要长内容时先给结论，再问要不要展开。`

/**
 * @returns {string} the built-in body
 */
export function defaultInstructions() {
  return BUILTIN_INSTRUCTIONS
}

/**
 * Create the sync body reader.
 *
 * Caching key is `(mtimeMs, size)`: one `statSync` per call, no read when the
 * file did not change. On any failure it falls back to the previous good text
 * (so a half-written file does not blank the section) and finally to the
 * built-in body.
 *
 * @param {object} options
 * @param {string} options.file absolute path of the body file
 * @param {number} options.maxChars character cap
 * @param {object} [options.logger] host logger, optional
 * @param {{ statSync: Function, readFileSync: Function }} [options.io] injectable for tests
 * @returns {() => string} current text to inject, never throws
 */
export function createInstructionsReader({ file, maxChars, logger, io } = {}) {
  const disk = io ?? fs
  /** @type {{ mtimeMs: number, size: number, text: string } | null} */
  let cache = null
  let warned = false

  const warnOnce = (message) => {
    if (warned) return
    warned = true
    try {
      logger?.warn?.(`im-frontdesk: ${message}`)
    } catch {
      // Logging must never affect the session.
    }
  }

  return function read() {
    try {
      const stat = disk.statSync(file)
      if (cache && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) return cache.text
      const text = normalizeText(disk.readFileSync(file, 'utf8'), maxChars, file)
      cache = { mtimeMs: stat.mtimeMs, size: stat.size, text }
      warned = false
      return text
    } catch (error) {
      // No file yet = the user has not customised anything: the built-in body
      // applies, so the plugin still works out of the box.
      if (cache?.text) {
        warnOnce(`正文读取失败，沿用上一版内容：${describe(error)}`)
        return cache.text
      }
      if (error?.code !== 'ENOENT') warnOnce(`正文读取失败，改用内置正文：${describe(error)}`)
      return normalizeText(defaultInstructions(), maxChars, '(内置正文)')
    }
  }
}

/**
 * Build the `text(context)` callback handed to `systemPrompt.section()`.
 *
 * Returns '' (section filtered out) for non-IM sessions and for subagents; the
 * front-desk instructions only make sense for a top-level IM conversation.
 *
 * @param {object} options
 * @param {{ maxChars: number }} options.settings
 * @param {() => string} options.read
 * @returns {(context?: unknown) => string}
 */
export function createSectionText({ settings, read }) {
  return function sectionText(context) {
    try {
      // Subagents come first: a delegated agent has no delegation budget of its
      // own, so "spawn subagents" would be pure noise for it.
      if (isDelegated(context)) return ''
      if (!isImSession(context)) return ''
      return read()
    } catch {
      // Anything unexpected during assembly must not escape: skipping the
      // section is always better than failing the request.
      return ''
    }
  }
}

/**
 * Normalize the body: strip BOM, CRLF -> LF, trim, truncate when oversized.
 *
 * An empty file means "the user turned this off" and returns '' — the section
 * registry drops it. It does not fall back to the built-in body, because that
 * would turn "off" into "cannot be turned off".
 *
 * @param {unknown} raw
 * @param {number} maxChars
 * @param {string} [source] only used in the truncation note
 * @returns {string}
 */
export function normalizeText(raw, maxChars, source = '') {
  let text = typeof raw === 'string' ? raw : String(raw ?? '')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  text = text.replace(/\r\n?/g, '\n').trim()
  if (!text) return ''
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 0
  if (limit > 0 && text.length > limit) {
    return `${text.slice(0, limit)}\n\n（im-frontdesk：正文超过 ${limit} 字符，已截断；完整内容见 ${source}）`
  }
  return text
}

function describe(error) {
  try {
    return String(error?.message ?? error ?? '未知错误')
  } catch {
    return '未知错误'
  }
}
