/**
 * 读正文 + 决定这一条请求要不要带它。
 *
 * 两条铁律：
 * 1. **绝不抛**——`section.text()` 抛异常会让整份系统提示词组装失败，
 *    等于把每个会话的每个请求都打死。所有路径都必须返回字符串。
 * 2. **绝不阻塞**——`text()` 在组装时**同步**调用，所以这里只做同步读 + mtime 缓存，
 *    每个请求最多一次 `statSync`，文件没变就不重读。
 */
import fs from 'node:fs'

import { defaultInstructions } from './defaults.js'

/**
 * @param {object} options
 * @param {string} options.file 正文文件绝对路径
 * @param {number} options.maxChars 字符上限
 * @param {object} [options.logger] 宿主 logger（可缺）
 * @param {object} [options.io] `{ statSync, readFileSync }`，测试注入
 * @returns {() => string} 每次调用返回"现在该注入的正文"，永不抛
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
      logger?.warn?.(`preface: ${message}`)
    } catch {
      // 日志失败不影响会话。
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
      // 文件不存在 = 还没建过这份自定义正文：用内置兜底，插件照样生效。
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
 * 组装这一条请求的系统提示词段文本。
 * @param {object} options
 * @param {{ agent?: object } | undefined} options.context `assemble()` 传进来的上下文（含 `agent`）
 * @param {{ skipSubagents: boolean }} options.settings
 * @param {() => string} options.read
 * @returns {string}
 */
export function createSectionText({ settings, read }) {
  return function sectionText(context) {
    try {
      if (settings.skipSubagents !== false && isDelegated(context?.agent)) return ''
      return read()
    } catch {
      // 组装期任何意外都不许冒出去：宁可不注入，也不能让请求失败。
      return ''
    }
  }
}

/**
 * 这个 agent 是不是被派出来的子智能体。
 *
 * 判据来自会话头（`session.header`）：`origin: 'subagent'` 或 `delegationDepth > 0`。
 * 两个都试，是因为头部字段随版本演进，单靠一个会在某次升级后静默失效。
 * 拿不到头部时按"不是子智能体"处理——宁可给顶层 agent 多注入一次，也不要整段消失。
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
 * 规范化正文：去 BOM、CRLF→LF、去首尾空白、超长截断。
 *
 * **空文件 = 使用者主动关掉这一段**（返回空串，注册表会把它过滤掉），
 * 这时不用内置正文顶上——那会让"想关掉"变成"关不掉"。
 *
 * @param {unknown} raw
 * @param {number} maxChars
 * @param {string} source 只用于截断说明
 * @returns {string}
 */
export function normalizeText(raw, maxChars, source = '') {
  let text = typeof raw === 'string' ? raw : String(raw ?? '')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  text = text.replace(/\r\n?/g, '\n').trim()
  if (!text) return ''
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 0
  if (limit > 0 && text.length > limit) {
    return `${text.slice(0, limit)}\n\n（preface：正文超过 ${limit} 字符，已截断；完整内容见 ${source}）`
  }
  return text
}

/**
 * 常设指令里的**三档标记**。
 *
 * - `delegation`：通用段（先拆后做、别串行、派了要说明）——关闭档不出现，加速/加急都出现；
 * - `speed` / `rush`：**档位专属措辞**——只有当前档那一块出现（片段由使用者自己写）。
 *
 * 为什么用注释标记而不是"按第几条硬编码"：正文是使用者自己维护的 Markdown，
 * 他会加条、改条、重排；用**标记**圈出"这一段只在某个档次/开启时出现"，
 * 结构由他自己控制，代码不需要认识任何一条的编号。
 *
 * 没有标记的正文按"原样注入"处理——老文件、完全自定义的文件都不会因为这版升级而变样。
 */
export const DELEGATION_START = '<!-- delegation:start -->'
export const DELEGATION_END = '<!-- delegation:end -->'
export const SPEED_START = '<!-- speed:start -->'
export const SPEED_END = '<!-- speed:end -->'
export const RUSH_START = '<!-- rush:start -->'
export const RUSH_END = '<!-- rush:end -->'

/**
 * 默认档顶上去的一句话（替换整个 `delegation` 段，其余档位段直接删掉）。
 *
 * 使用者 2026-11-17 的需求：把「关」改称「默认」，含义相当于不强调是否派子任务——
 * 所以这里说的是**不强调**，不是"禁止"：模型自己判断该并行就并行，插件不催、也不因此拒绝工具。
 */
export const DELEGATION_OFF_NOTICE =
  '（本会话的多子任务档位是「默认」：不强调派不派子智能体——需要并行就拆、不需要就自己做；' +
  '插件不催、也不会因为没拆而拒绝工具。要强调时按会话头部按钮或 Ctrl+Alt+M 切到「加速 / 加急」。）'

/**
 * 按会话档次裁剪常设指令正文。
 *
 * | 档次 | `delegation` 段 | `speed` 段 | `rush` 段 |
 * | :--- | :--- | :--- | :--- |
 * | `off` | 换成 `DELEGATION_OFF_NOTICE` | 删掉 | 删掉 |
 * | `speed` | 保留正文（去标记） | 保留正文（去标记） | 删掉 |
 * | `rush` | 保留正文（去标记） | 删掉 | 保留正文（去标记） |
 *
 * 任何标记不配对时都按"不动"处理：**绝不吞正文**。
 *
 * @param {string} text 正文
 * @param {string} level `off` / `speed` / `rush`
 * @returns {string}
 */
export function applyLevels(text, level) {
  try {
    const source = typeof text === 'string' ? text : ''
    if (!source) return ''
    const key = level === 'speed' || level === 'rush' ? level : 'off'
    const hasAny = [DELEGATION_START, SPEED_START, RUSH_START].some((marker) => source.includes(marker))
    if (!hasAny) return source

    let out = render(source, DELEGATION_START, DELEGATION_END, key === 'off' ? DELEGATION_OFF_NOTICE : undefined)
    out = render(out, SPEED_START, SPEED_END, key === 'speed' ? undefined : '')
    out = render(out, RUSH_START, RUSH_END, key === 'rush' ? undefined : '')
    return collapse(out)
  } catch {
    // 组装期任何意外都不许冒出去。
    return typeof text === 'string' ? text : ''
  }
}

/** 兼容旧名字（0.2.0 的两态接口）：开 = 加速，关 = 关闭。 */
export function applyDelegationMode(text, on) {
  return applyLevels(text, on ? 'speed' : 'off')
}

/**
 * 把一对标记之间的内容换成 `replacement`；`undefined` = 只去掉标记、保留正文。
 * 标记缺失或不配对时原样返回（不吞正文）。
 */
function render(text, startMarker, endMarker, replacement) {
  const start = text.indexOf(startMarker)
  if (start < 0) return text
  const end = text.indexOf(endMarker, start + startMarker.length)
  if (end <= start) return text
  const body = text.slice(start + startMarker.length, end)
  const next = replacement === undefined ? body : replacement
  return text.slice(0, start) + next + text.slice(end + endMarker.length)
}

/** 收掉标记留下的多余空行与行尾空格（不影响正文内容）。 */
function collapse(text) {
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function describe(error) {
  return String(error?.message ?? error ?? '未知错误')
}
