/**
 * Note body handling: format recognition and "give me readable text".
 *
 * Youdao stores three different body encodings behind the same download
 * endpoint, and the extension is the only reliable hint:
 *
 *   `.md`                     -> Markdown source, return it **untouched**
 *   anything else, starts `<`  -> XML rich text (`<?xml ...><note>...`)
 *   anything else, starts `{`  -> JSON rich text
 *   anything else              -> legacy HTML
 *
 * For the three rich-text encodings this module deliberately **does not
 * deserialise**: a faithful round-trip needs the full schema, and a half-guessed
 * one would corrupt the note on the way back. It only extracts readable text,
 * which is what "读正文" needs.
 */

/** Formats this plugin names in its output. */
export const FORMATS = Object.freeze(['md', 'xml', 'json', 'html'])

/** Keys that usually carry the visible text of a rich-text node. */
const TEXT_KEYS = ['text', 'content', 'value', 'plain', 'bodyString', 'title']

/** Keys that are layout/metadata, not words the user typed. */
const SKIP_KEYS = new Set([
  'id', 'type', 'tag', 'name', 'key', 'style', 'color', 'size', 'font', 'fontSize',
  'fontFamily', 'fontWeight', 'align', 'indent', 'level', 'url', 'src', 'href',
  'x', 'y', 'width', 'height', 'version', 'createTime', 'modifyTime', 'fileId',
  'parentId', 'cstk', 'domain', 'pos', 'offset', 'length', 'attrs', 'attr', 'meta',
])

/**
 * Does this markup look like a rich-text document rather than Markdown that
 * happens to contain a `<`? Only used when the file name is unknown.
 * @param {string} head first few hundred characters
 */
function looksLikeMarkup(head) {
  return /<\s*(!doctype|html|body|head|note|doc|section|div|p|span|table|ul|ol|li|h[1-6]|br)\b/i.test(head)
}

/**
 * Decide which of the four encodings a downloaded body uses.
 *
 * With a file name the rule is the verified one (`.md` = Markdown, otherwise
 * `<?xml` = XML, `{` = JSON, neither = legacy HTML). Without a name - `read`
 * accepts a bare id - the content is sniffed instead, and plain text is then
 * reported as Markdown rather than "HTML with no tags".
 *
 * @param {{ name?: string, body?: string }} input
 * @returns {{ format: 'md'|'xml'|'json'|'html', from: 'name'|'content' }}
 */
export function detectFormat(input = {}) {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const body = typeof input.body === 'string' ? input.body : String(input.body ?? '')
  const head = body.trimStart().slice(0, 300)
  const lower = name.toLowerCase()
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return { format: 'md', from: 'name' }
  if (head.startsWith('<?xml')) return { format: 'xml', from: name ? 'name' : 'content' }
  if (head.startsWith('{') || head.startsWith('[')) return { format: 'json', from: name ? 'name' : 'content' }
  if (name) return { format: 'html', from: 'name' }
  if (looksLikeMarkup(head)) return { format: 'html', from: 'content' }
  return { format: 'md', from: 'content' }
}

/**
 * Decode the five named entities plus numeric ones. Unknown names are left
 * alone - guessing would silently rewrite the user's text.
 * @param {string} text
 */
export function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return text.replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, code) => {
    if (code.startsWith('#')) {
      const hex = code[1] === 'x' || code[1] === 'X'
      const digits = hex ? code.slice(2) : code.slice(1)
      const value = Number.parseInt(digits, hex ? 16 : 10)
      if (!Number.isFinite(value) || value < 9 || value > 0x10ffff) return match
      try {
        return String.fromCodePoint(value)
      } catch {
        return match
      }
    }
    const hit = named[code.toLowerCase()]
    return hit === undefined ? match : hit
  })
}

/**
 * Strip markup down to its words, turning block boundaries into newlines.
 * Every pattern is bounded, so a malformed document cannot blow up the parser.
 * @param {string} markup
 */
export function stripMarkup(markup) {
  let text = String(markup ?? '')
  text = text.replace(/<!--[\s\S]*?-->/g, '')
  text = text.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '')
  text = text.replace(/<\?[\s\S]*?\?>/g, '')
  text = text.replace(/<![^>]{0,400}>/g, '')
  text = text.replace(/<\/?(br|hr)\b[^>]{0,400}>/gi, '\n')
  text = text.replace(
    /<\/(p|div|li|tr|h[1-6]|section|article|blockquote|pre|table|ul|ol|dd|dt|td|th)\s*>/gi,
    '\n',
  )
  text = text.replace(/<[^>]{0,400}>/g, '')
  return decodeEntities(text)
}

/**
 * Walk a JSON rich-text document and collect its visible strings. Text-carrying
 * keys are preferred; when a node has none, its children are walked instead.
 * @param {unknown} node
 * @param {string[]} out
 */
function collectJsonText(node, out) {
  if (node === null || node === undefined) return
  if (typeof node === 'string') {
    out.push(node)
    return
  }
  if (typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) collectJsonText(item, out)
    return
  }
  const keys = TEXT_KEYS.filter((key) => key in node)
  for (const key of keys) collectJsonText(node[key], out)
  for (const [key, value] of Object.entries(node)) {
    if (keys.includes(key) || SKIP_KEYS.has(key)) continue
    collectJsonText(value, out)
  }
}

/**
 * Normalise extracted text: LF line endings, no NULs, no trailing spaces, no
 * runs of three or more blank lines.
 * @param {string} text
 */
export function sanitizeText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Readable text for a downloaded body.
 *
 * Markdown is returned verbatim (that *is* the readable text, and rewriting it
 * would lose emphasis the user typed). Rich text is degraded, never parsed
 * back into a document.
 *
 * @param {string} body raw download body
 * @param {'md'|'xml'|'json'|'html'} format result of {@link detectFormat}
 * @returns {string}
 */
export function toPlainText(body, format) {
  const raw = typeof body === 'string' ? body : String(body ?? '')
  if (format === 'md') return raw
  if (format === 'json') {
    try {
      const parsed = JSON.parse(raw)
      const out = []
      collectJsonText(parsed, out)
      const joined = sanitizeText(out.join('\n'))
      if (joined) return joined
    } catch {
      // Not JSON after all: fall back to reading it as markup below.
    }
    return sanitizeText(stripMarkup(raw))
  }
  return sanitizeText(stripMarkup(raw))
}

/**
 * Cut text at `limit` characters, reporting what was cut instead of hiding it.
 * @param {string} text
 * @param {number} limit
 * @returns {{ text: string, truncated: boolean, totalChars: number }}
 */
export function truncateText(text, limit) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : value.length
  if (value.length <= cap) return { text: value, truncated: false, totalChars: value.length }
  return { text: value.slice(0, cap), truncated: true, totalChars: value.length }
}
