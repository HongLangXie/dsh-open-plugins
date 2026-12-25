/**
 * Markdown 记忆的解析与渲染。
 *
 * 格式约定（使用者可以直接手改，改完保存即生效）：
 *   - **只有 `- ` / `* ` / `+ ` 开头的行算一条**；标题、引用、空行、散句一律忽略。
 *   - 所以文件里可以随便写注释，注释不会变成记忆。
 *
 * 为什么是 Markdown 而不是数据库：使用者要能直接打开看、直接改。
 * 见 设计文档 第一节。
 */
import { createHash } from 'node:crypto'

const ENTRY_LINE = /^\s*[-*+]\s+(.*\S)\s*$/

/**
 * 规范化一条记忆：去 BOM、CRLF→LF、折叠空白、去掉行首标记与行尾句号。
 *
 * 规范化必须**幂等**——hash 建立在它之上，不幂等会让同一条记忆算出两个 id。
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeEntry(raw) {
  let text = typeof raw === 'string' ? raw : String(raw ?? '')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  text = text.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim()
  text = text.replace(/^[-*+]\s+/, '')
  text = text.replace(/[。；;]+$/, '')
  return text.trim()
}

/**
 * 一条记忆的稳定 id：规范化文本的 sha256 前 16 位。
 *
 * 用内容哈希而不是自增序号，是为了让"使用者手改 Markdown"与"插件写"共用同一套身份：
 * 改一个字就是另一条，删掉再写回来还是同一条。
 *
 * @param {string} text
 * @returns {string}
 */
export function hashEntry(text) {
  return createHash('sha256').update(normalizeEntry(text)).digest('hex').slice(0, 16)
}

/**
 * 从 Markdown 正文里解析出条目。
 *
 * @param {unknown} raw
 * @returns {Array<{ id: string, text: string, line: number }>}
 */
export function parseEntries(raw) {
  const out = []
  const lines = String(raw ?? '').replace(/\r\n?/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const match = ENTRY_LINE.exec(lines[i])
    if (!match) continue
    const text = normalizeEntry(match[1])
    if (!text) continue
    out.push({ id: hashEntry(text), text, line: i + 1 })
  }
  return out
}

/**
 * 把条目渲染回 Markdown。
 *
 * @param {Array<string | { text: string }>} entries
 * @param {{ title: string, note?: string }} options
 * @returns {string}
 */
export function renderEntries(entries, { title, note }) {
  const head = [`# ${title}`, '']
  if (note) head.push(`> ${note}`, '')
  const body = entries.map((entry) => `- ${typeof entry === 'string' ? entry : entry.text}`)
  return `${[...head, ...body].join('\n')}\n`
}

/**
 * 按 id 或文本找一条。`id` 优先；`text` 走规范化后的完全匹配，再退化成包含匹配。
 *
 * @param {Array<{ id: string, text: string }>} entries
 * @param {{ id?: string, text?: string }} query
 * @returns {{ index: number, entry: { id: string, text: string } } | null}
 */
export function findEntry(entries, query) {
  const id = typeof query?.id === 'string' ? query.id.trim() : ''
  if (id) {
    const index = entries.findIndex((entry) => entry.id === id)
    return index >= 0 ? { index, entry: entries[index] } : null
  }
  const needle = normalizeEntry(query?.text)
  if (!needle) return null
  const exact = entries.findIndex((entry) => normalizeEntry(entry.text) === needle)
  if (exact >= 0) return { index: exact, entry: entries[exact] }
  const partial = entries.findIndex((entry) => normalizeEntry(entry.text).includes(needle))
  return partial >= 0 ? { index: partial, entry: entries[partial] } : null
}
