/**
 * Zero-dependency Markdown parser for the Feishu plugin.
 *
 * The client bundle can only afford `react`, so parsing happens on the host:
 * `parseMarkdown` returns blocks, `parseInline` returns runs. The output is
 * plain data — never HTML — so the client renders runs as React text nodes.
 */

const WORD_CHAR = /[0-9A-Za-z]/
// Only safe schemes become a link; a `javascript:` URL stays literal text.
const LINK_SCHEME = /^(?:https?:\/\/|mailto:)/i
const FLAGS = ['bold', 'italic', 'code', 'strike']
const withStyle = (style, mark) => ({ ...style, [mark]: true })

function mkRun(text, style, link) {
  const run = { text }
  for (const flag of FLAGS) if (style[flag]) run[flag] = true
  if (link) run.link = link
  return run
}
const styleKey = (r) => `${+!!r.bold}${+!!r.italic}${+!!r.code}${+!!r.strike}|${r.link || ''}`

/** Append a run, merging it into the previous one when the styles match. */
function pushRun(runs, run) {
  if (!run.text) return
  const last = runs[runs.length - 1]
  if (last && styleKey(last) === styleKey(run)) last.text += run.text
  else runs.push(run)
}

/** Read a `code span` starting at `start`; null when it is never closed. */
function readCode(text, start) {
  let n = 0
  while (text[start + n] === '`') n += 1
  let j = start + n
  while (j < text.length) {
    let m = 0
    while (text[j + m] === '`') m += 1
    if (m === 0) { j += 1; continue }
    if (m === n) {
      let body = text.slice(start + n, j).replace(/\n/g, ' ')
      if (body.length > 2 && body.startsWith(' ') && body.endsWith(' ')) body = body.slice(1, -1)
      return { text: body, end: j + n }
    }
    j += m
  }
  return null
}

/** Read `[label](url)`; null when the shape or the scheme does not qualify. */
function readLink(text, start) {
  let depth = 0
  let i = start
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue }
    if (text[i] === '[') depth += 1
    else if (text[i] === ']' && (depth -= 1) === 0) break
    i += 1
  }
  if (i >= text.length || text[i + 1] !== '(') return null
  let j = i + 2
  while (j < text.length) {
    if (text[j] === '\\') { j += 2; continue }
    if (text[j] === ')') break
    j += 1
  }
  if (j >= text.length) return null
  const url = text.slice(i + 2, j).trim()
  return LINK_SCHEME.test(url) ? { label: text.slice(start + 1, i), url, end: j + 1 } : null
}

/** Find the closing delimiter, skipping escapes and code spans. */
function findClose(text, start, delim, underscore) {
  let j = start
  while (j < text.length) {
    const ch = text[j]
    if (ch === '\\') { j += 2; continue }
    if (ch === '`') {
      const span = readCode(text, j)
      if (span) { j = span.end; continue }
    }
    // A lone `*` must not close on the first half of a `**` pair.
    if (delim.length === 1 && ch === delim && text[j + 1] === delim) { j += 2; continue }
    if (text.startsWith(delim, j) && j > start && !/\s/.test(text[j - 1])) {
      if (!underscore || !WORD_CHAR.test(text[j + delim.length] || '')) return j
    }
    j += 1
  }
  return -1
}

function inline(text, style, link) {
  const runs = []
  let buf = ''
  const flush = () => {
    if (buf) { pushRun(runs, mkRun(buf, style, link)); buf = '' }
  }
  const emit = (inner, marked, innerLink) => {
    flush()
    for (const r of inline(inner, marked, innerLink ?? link)) pushRun(runs, r)
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length) {
      buf += text[i + 1]
      i += 2
      continue
    }
    if (ch === '`') {
      const span = readCode(text, i)
      if (span) {
        // Code spans are literal: no emphasis is parsed inside them.
        flush()
        pushRun(runs, mkRun(span.text, withStyle(style, 'code'), link))
        i = span.end
        continue
      }
    }
    if (ch === '*' || ch === '_' || ch === '~') {
      const doubled = text[i + 1] === ch
      const mark = ch === '~' ? (doubled ? 'strike' : '') : doubled ? 'bold' : 'italic'
      const delim = doubled ? ch + ch : ch
      const next = text[i + delim.length]
      const canOpen = mark !== '' && next !== undefined && !/\s/.test(next) &&
        (ch !== '_' || i === 0 || !WORD_CHAR.test(text[i - 1]))
      const close = canOpen ? findClose(text, i + delim.length, delim, ch === '_') : -1
      if (close > 0) {
        // A triple run lends one star to inner emphasis, e.g. `**a *b***`.
        let run = 0
        while (text[close + run] === ch) run += 1
        const triple = delim.length === 2 && run === 3
        emit(text.slice(i + delim.length, triple ? close + 1 : close), withStyle(style, mark))
        i = triple ? close + 3 : close + delim.length
        continue
      }
    } else if (ch === '[') {
      const found = readLink(text, i)
      if (found) {
        emit(found.label, style, found.url)
        i = found.end
        continue
      }
    }
    buf += ch
    i += 1
  }
  flush()
  return runs
}

/** Parse one line (or fragment) into runs; non-strings give `[]`, never throws. */
export function parseInline(text) {
  if (typeof text !== 'string' || text === '') return []
  return inline(text, {}, undefined)
}

const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const ITEM_RE = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/
const QUOTE_RE = /^ {0,3}>[ \t]?(.*)$/
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const isBlank = (line) => line === undefined || line.trim() === ''

function matchFence(line) {
  const m = FENCE_RE.exec(line)
  return m ? { char: m[1][0], len: m[1].length, info: m[2].trim() } : null
}

/** Split a GFM row into trimmed cells, honouring `\|`. */
function splitRow(line) {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  return s.replace(/\\\|/g, '\u0000').split('|').map((c) => c.replace(/\u0000/g, '|').trim())
}
/** A delimiter row: only `-` runs with optional `:` alignment markers. */
const isDelimRow = (line) =>
  Boolean(line) && line.includes('-') && splitRow(line).every((c) => /^:?-+:?$/.test(c))

function isTableStart(line, next) {
  if (!line.includes('|') || next === undefined || !isDelimRow(next)) return false
  return splitRow(line).length > 1 && splitRow(line).length === splitRow(next).length
}

function startsBlock(line, next) {
  if (isBlank(line) || matchFence(line)) return true
  if (HEADING_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line) || ITEM_RE.test(line)) return true
  return isTableStart(line, next)
}

function parseTable(lines, start) {
  const head = splitRow(lines[start])
  const rows = []
  let i = start + 2
  while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|') && !matchFence(lines[i])) {
    const cells = splitRow(lines[i])
    rows.push(head.map((_, c) => parseInline(cells[c] ?? '')))
    i += 1
  }
  return { block: { type: 'table', header: head.map((c) => parseInline(c)), rows }, end: i }
}

function parseList(lines, start) {
  const ordered = /^\d/.test(ITEM_RE.exec(lines[start])[2])
  const items = []
  let i = start
  while (i < lines.length) {
    const m = ITEM_RE.exec(lines[i])
    if (!m) {
      // A blank line continues the list only when another item follows it.
      if (!isBlank(lines[i])) break
      let k = i + 1
      while (k < lines.length && isBlank(lines[k])) k += 1
      const nxt = k < lines.length ? ITEM_RE.exec(lines[k]) : null
      if (!nxt || /^\d/.test(nxt[2]) !== ordered) break
      i = k
      continue
    }
    if (/^\d/.test(m[2]) !== ordered) break
    const item = { level: Math.floor(m[1].length / 2), runs: parseInline(m[3].trim()) }
    items.push(item)
    i += 1
    // Indented lines belong to this item; fold them in so nothing is lost.
    while (i < lines.length && /^ {2,}\S/.test(lines[i]) && !ITEM_RE.test(lines[i])) {
      for (const r of parseInline(lines[i].trim())) pushRun(item.runs, r)
      i += 1
    }
  }
  return { block: { type: 'list', ordered, items }, end: i }
}

/**
 * Parse a Markdown body into blocks **with source mapping**: every block also carries its
 * verbatim `raw` text plus `start`/`end` character offsets into the normalised body.
 *
 * The tab's 「实时」 mode edits one block and splices the new text back by those offsets, so
 * this variant exists next to the meaning-only `parseMarkdown` below. Non-strings and empty
 * input give `[]`; this never throws.
 */
export function parseWithSource(text) {
  if (typeof text !== 'string' || text === '') return []
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const blocks = []
  let i = 0
  // Character offset of each line start, so every block can carry its exact source range.
  // The tab's 「实时」 mode edits one block and splices the new text back by these offsets.
  const offsets = []
  let cursor = 0
  for (const line of lines) {
    offsets.push(cursor)
    cursor += line.length + 1
  }
  const offsetOf = (lineIndex) => (lineIndex < lines.length ? offsets[lineIndex] : normalized.length)
  let blockFrom = 0
  const push = (block) => {
    const raw = lines.slice(blockFrom, i).join('\n')
    const start = offsetOf(blockFrom)
    blocks.push(Object.assign({}, block, { raw, start, end: start + raw.length }))
  }

  while (i < lines.length) {
    const line = lines[i]
    if (isBlank(line)) { i += 1; continue }
    blockFrom = i

    const fence = matchFence(line)
    if (fence) {
      const body = []
      for (i += 1; i < lines.length; i += 1) {
        const closing = matchFence(lines[i])
        if (closing && closing.char === fence.char && closing.len >= fence.len && closing.info === '') {
          i += 1
          break
        }
        body.push(lines[i])
      }
      push({ type: 'code', lang: fence.info.split(/\s+/)[0] || '', text: body.join('\n') })
      continue
    }

    const heading = HEADING_RE.exec(line)
    if (heading) {
      const content = (heading[2] || '').trim().replace(/[ \t]+#+[ \t]*$/, '')
      i += 1
      push({ type: 'heading', level: heading[1].length, runs: parseInline(content) })
      continue
    }

    if (HR_RE.test(line)) { i += 1; push({ type: 'hr' }); continue }

    if (QUOTE_RE.test(line)) {
      const parts = []
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        parts.push(QUOTE_RE.exec(lines[i])[1])
        i += 1
      }
      push({ type: 'quote', runs: parseInline(parts.join('\n')) })
      continue
    }

    const table = isTableStart(line, lines[i + 1]) ? parseTable(lines, i) : null
    if (table) { i = table.end; push(table.block); continue }

    const list = ITEM_RE.test(line) ? parseList(lines, i) : null
    if (list) { i = list.end; push(list.block); continue }

    // Paragraph. 笔记里"一行一条记录"（账号/密码/命令）很常见，而标准 Markdown 会把单个换行
    // 折叠成空格 —— 那正是「渲染前分行、渲染后挤成一行」。所以这里**保留段落内换行**，
    // 客户端把 \n 渲染成 <br>。英文长句被折行的代价，比"密码和命令粘成一行"小得多。
    const para = []
    while (i < lines.length && !startsBlock(lines[i], lines[i + 1])) {
      para.push(lines[i].trimEnd())
      i += 1
    }
    if (para.length === 0) { para.push(line.trimEnd()); i += 1 }
    push({ type: 'paragraph', runs: parseInline(para.join('\n')) })
  }

  return blocks
}

/**
 * Meaning-only view of the parse: the same blocks minus the source-mapping fields.
 * Rendering never needs offsets; the live editor asks for them via parseWithSource.
 */
export function parseMarkdown(text) {
  return parseWithSource(text).map((block) => {
    const { raw, start, end, ...rest } = block
    void raw
    void start
    void end
    return rest
  })
}
