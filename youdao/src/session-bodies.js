/**
 * The six action bodies.
 *
 * Each function returns **script source** (a string) that assumes the shared
 * helpers from session-scripts.js are already in scope, and every caller value
 * arrives pre-serialised by `literal()` from the same module.
 *
 * Design notes that hold for all of them:
 *   - they resolve to plain JSON and turn every failure into `{ ok: false, error }`;
 *   - they never return a cookie value (`status` reports `cstkPresent` only);
 *   - reads are idempotent; writes happen only in `create` / `append_write`.
 */
import { literal } from './session-scripts.js'

/** Scan bounds, the same shape the cookie path uses (bounded on purpose). */
export const MAX_SCAN_DIRS = 120
export const MAX_SCAN_DEPTH = 6
export const MAX_LOCATE_DIRS = 24
export const MAX_LOCATE_DEPTH = 3

/** Resolve a folder or fail with one sentence; shared by list / create. */
export function requireFolder(path, dirId) {
  return `
let dirPath = ${literal(path)}
let dirId = ${literal(dirId)}
if (!dirId) {
  const resolved = await resolveOne(dirPath)
  if (!resolved.ok) return { ok: false, error: resolved.error, path: dirPath, dirId: '', entries: [] }
  if (!resolved.entry.isDir) {
    return { ok: false, error: '「' + dirPath + '」是一篇笔记，不是目录', path: dirPath, dirId: '', entries: [] }
  }
  dirId = resolved.entry.id
}
`
}

/** `status`: read the root id, and say whether the tab looks logged in. */
export function statusBody() {
  return `
if (!cstk) {
  return { ok: false, rootId: '', rootName: '', loggedIn: false, cstkPresent: false, error: '这个页面拿不到 YNOTE_CSTK：还没登录，或当前标签页不是 note.youdao.com' }
}
const resolved = await resolveOne('/')
if (!resolved.ok) {
  return { ok: false, rootId: '', rootName: '', loggedIn: false, cstkPresent: true, error: resolved.error }
}
const root = resolved.entries.length ? resolved.entries[0] : null
if (!root) {
  return { ok: false, rootId: '', rootName: '', loggedIn: false, cstkPresent: true, error: '根目录读出来是空的：这个会话可能不完整' }
}
return { ok: true, rootId: root.id, rootName: root.name, loggedIn: true, cstkPresent: true, error: '' }
`
}

/** `list`: breadth-first, bounded by entries and by directory count. */
export function listBody(path, dirId, recursive, limit) {
  return `
const recursive = ${literal(recursive === true)}
const limit = ${literal(limit)}
const maxDirs = ${literal(MAX_SCAN_DIRS)}
const maxDepth = ${literal(MAX_SCAN_DEPTH)}
${requireFolder(path, dirId)}
const collected = []
const queue = [{ id: dirId, path: dirPath, depth: 0 }]
let scannedDirs = 0
while (queue.length && collected.length < limit && scannedDirs < maxDirs) {
  const current = queue.shift()
  scannedDirs += 1
  const listed = await listChildren(current.id)
  if (!listed.ok) {
    return { ok: false, error: listed.error, path: dirPath, dirId: dirId, scannedDirs: scannedDirs, entries: [] }
  }
  for (const entry of listed.entries) {
    const entryPath = joinPath(current.path, entry.name)
    collected.push({ id: entry.id, name: entry.name, isDir: entry.isDir, modifiedAt: entry.modifiedAt, path: entryPath })
    if (recursive && entry.isDir && current.depth + 1 <= maxDepth) {
      queue.push({ id: entry.id, path: entryPath, depth: current.depth + 1 })
    }
  }
}
collected.sort((left, right) => {
  if (left.isDir !== right.isDir) return left.isDir ? -1 : 1
  return String(left.name).localeCompare(String(right.name), 'zh-Hans-CN')
})
const entries = collected.slice(0, limit)
return {
  ok: true,
  path: dirPath,
  dirId: dirId,
  recursive: recursive,
  scannedDirs: scannedDirs,
  total: collected.length,
  returned: entries.length,
  truncated: collected.length > entries.length,
  entries: entries,
  error: '',
}
`
}

/**
 * `read`: download one body and degrade it to text.
 *
 * The format rules and the text extraction are a **slim copy** of src/parse.js:
 * shipping the full parser into a page would be more code than the whole action,
 * and the promise here is only "you can read the words".
 */
export function readBody(path, id, maxChars) {
  return `
const maxChars = ${literal(maxChars)}
let path = ${literal(path)}
let fileId = ${literal(id)}
let name = ''
if (!fileId) {
  const resolved = await resolveOne(path)
  if (!resolved.ok) {
    return { ok: false, error: resolved.error, fileId: '', name: '', path: path, format: '', text: '', chars: 0, totalChars: 0, truncated: false }
  }
  if (resolved.entry.isDir) {
    return { ok: false, error: '「' + path + '」是目录，读正文要给一篇笔记', fileId: '', name: '', path: path, format: '', text: '', chars: 0, totalChars: 0, truncated: false }
  }
  fileId = resolved.entry.id
  name = resolved.entry.name
}
const out = await downloadBody(fileId)
if (!out.ok) {
  return { ok: false, error: out.error, fileId: fileId, name: name, path: path, format: '', text: '', chars: 0, totalChars: 0, truncated: false }
}
const raw = String(out.text === undefined || out.text === null ? '' : out.text)
const format = detectFormat(name, raw)
const full = plainText(raw, format)
const truncated = full.length > maxChars
const text = truncated ? full.slice(0, maxChars) : full
return {
  ok: true,
  fileId: fileId,
  name: name,
  path: path,
  format: format,
  text: text,
  chars: text.length,
  totalChars: full.length,
  truncated: truncated,
  error: '',
}
function detectFormat(fileName, body) {
  const lower = String(fileName || '').toLowerCase()
  const head = String(body || '').trimStart().slice(0, 300)
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'md'
  if (head.startsWith('<?xml')) return 'xml'
  if (head.startsWith('{') || head.startsWith('[')) return 'json'
  if (fileName) return 'html'
  return /<\\s*(!doctype|html|body|note|doc|section|div|p|span|table|ul|ol|li|h[1-6]|br)\\b/i.test(head) ? 'html' : 'md'
}
function sanitizeText(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\\r\\n?/g, '\\n')
    .replace(/[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f]/g, '')
    .replace(/[ \\t]+$/gm, '')
    .replace(/\\n{3,}/g, '\\n\\n')
    .trim()
}
function decodeEntities(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return String(value).replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, code) => {
    if (code.charAt(0) === '#') {
      const hex = code.charAt(1) === 'x' || code.charAt(1) === 'X'
      const digits = hex ? code.slice(2) : code.slice(1)
      const point = Number.parseInt(digits, hex ? 16 : 10)
      if (!Number.isFinite(point) || point < 9 || point > 0x10ffff) return match
      try {
        return String.fromCodePoint(point)
      } catch (error) {
        return match
      }
    }
    const hit = named[code.toLowerCase()]
    return hit === undefined ? match : hit
  })
}
function stripTags(markup) {
  let text = String(markup === undefined || markup === null ? '' : markup)
  text = text.replace(/<!--[\\s\\S]*?-->/g, '')
  text = text.replace(/<script\\b[\\s\\S]*?<\\/script\\s*>/gi, '')
  text = text.replace(/<style\\b[\\s\\S]*?<\\/style\\s*>/gi, '')
  text = text.replace(/<\\?[\\s\\S]*?\\?>/g, '')
  text = text.replace(/<![^>]{0,400}>/g, '')
  text = text.replace(/<\\/?(br|hr)\\b[^>]{0,400}>/gi, '\\n')
  text = text.replace(/<\\/(p|div|li|tr|h[1-6]|section|article|blockquote|pre|table|ul|ol|dd|dt|td|th)\\s*>/gi, '\\n')
  text = text.replace(/<[^>]{0,400}>/g, '')
  return decodeEntities(text)
}
function plainText(body, format) {
  const raw = String(body === undefined || body === null ? '' : body)
  if (format === 'md') return raw
  if (format === 'json') {
    try {
      const collected = []
      const walk = (node) => {
        if (node === null || node === undefined) return
        if (typeof node === 'string') {
          collected.push(node)
          return
        }
        if (typeof node !== 'object') return
        if (Array.isArray(node)) {
          for (const item of node) walk(item)
          return
        }
        const keys = ['text', 'content', 'value', 'plain', 'bodyString', 'title']
        for (const key of keys) if (key in node) walk(node[key])
        for (const key of Object.keys(node)) if (keys.indexOf(key) < 0) walk(node[key])
      }
      walk(JSON.parse(raw))
      const joined = sanitizeText(collected.join('\\n'))
      if (joined) return joined
    } catch (error) {
      // Not JSON after all: read it as markup below.
    }
  }
  return sanitizeText(stripTags(raw))
}
`
}

/** `create`: one `push` with `req_from=create`. */
export function createBody(folderPath, name, content) {
  return `
const folderPath = ${literal(folderPath)}
const name = ${literal(name)}
const content = ${literal(content)}
const resolved = await resolveOne(folderPath)
if (!resolved.ok) {
  return { ok: false, error: resolved.error, fileId: '', parentId: '', name: name, path: '', chars: 0 }
}
if (!resolved.entry.isDir) {
  return { ok: false, error: '「' + folderPath + '」是笔记不是目录，不能往里新建', fileId: '', parentId: '', name: name, path: '', chars: 0 }
}
const nowMs = Date.now()
const fileId = 'WEB' + randomHex(32)
const out = await pushSync({
  fileId: fileId,
  parentId: resolved.entry.id,
  name: name,
  domain: 1,
  rootVersion: -1,
  createTime: nowMs,
  modifyTime: nowMs,
  bodyString: content,
  transactionId: randomHex(32),
  transactionTime: nowMs,
  req_from: 'create',
})
if (!out.ok) {
  return { ok: false, error: out.error, fileId: fileId, parentId: resolved.entry.id, name: name, path: joinPath(folderPath, name), chars: content.length }
}
return {
  ok: true,
  error: '',
  fileId: fileId,
  parentId: resolved.entry.id,
  name: name,
  path: joinPath(folderPath, name),
  chars: content.length,
}
`
}

/**
 * `append_read`: everything `append_write` needs, and nothing written.
 *
 * With a path the parent id costs one extra `getByPath`; with only an id there
 * is no "metadata by id" endpoint, so it walks the tree breadth-first under
 * hard bounds (the same trade-off as src/client.js `locateById`).
 */
export function appendReadBody(path, id, maxChars) {
  return `
const maxChars = ${literal(maxChars)}
const maxDirs = ${literal(MAX_LOCATE_DIRS)}
const maxDepth = ${literal(MAX_LOCATE_DEPTH)}
let path = ${literal(path)}
let fileId = ${literal(id)}
let name = ''
let parentId = ''
if (!fileId) {
  const resolved = await resolveOne(path)
  if (!resolved.ok) {
    return { ok: false, error: resolved.error, fileId: '', parentId: '', name: '', path: path, format: '', oldBody: '', totalChars: 0, truncated: false }
  }
  if (resolved.entry.isDir) {
    return { ok: false, error: '「' + path + '」是目录，不能追加', fileId: '', parentId: '', name: '', path: path, format: '', oldBody: '', totalChars: 0, truncated: false }
  }
  fileId = resolved.entry.id
  name = resolved.entry.name
  const cut = path.lastIndexOf('/')
  const parentPath = cut <= 0 ? '/' : path.slice(0, cut)
  const parent = await resolveOne(parentPath)
  if (!parent.ok) {
    return { ok: false, error: '找不到父目录：' + parent.error, fileId: fileId, parentId: '', name: name, path: path, format: '', oldBody: '', totalChars: 0, truncated: false }
  }
  parentId = parent.entry.id
} else {
  const root = await resolveOne('/')
  if (!root.ok) {
    return { ok: false, error: root.error, fileId: fileId, parentId: '', name: '', path: '', format: '', oldBody: '', totalChars: 0, truncated: false }
  }
  const queue = [{ id: root.entry.id, path: '/', depth: 0 }]
  let visited = 0
  while (queue.length && visited < maxDirs && !parentId) {
    const current = queue.shift()
    visited += 1
    const listed = await listChildren(current.id)
    if (!listed.ok) {
      return { ok: false, error: listed.error, fileId: fileId, parentId: '', name: '', path: '', format: '', oldBody: '', totalChars: 0, truncated: false }
    }
    for (const entry of listed.entries) {
      const entryPath = joinPath(current.path, entry.name)
      if (entry.id === fileId && !entry.isDir) {
        parentId = current.id
        name = entry.name
        path = entryPath
        break
      }
      if (entry.isDir && current.depth + 1 <= maxDepth) {
        queue.push({ id: entry.id, path: entryPath, depth: current.depth + 1 })
      }
    }
  }
  if (!parentId) {
    return { ok: false, error: '按 id 没在目录树里找到（只扫了有限几层）。请改传 path。', fileId: fileId, parentId: '', name: '', path: '', format: '', oldBody: '', totalChars: 0, truncated: false }
  }
}
const out = await downloadBody(fileId)
if (!out.ok) {
  return { ok: false, error: out.error, fileId: fileId, parentId: parentId, name: name, path: path, format: '', oldBody: '', totalChars: 0, truncated: false }
}
const raw = String(out.text === undefined || out.text === null ? '' : out.text)
const lower = String(name || '').toLowerCase()
const head = raw.trimStart()
const format = lower.endsWith('.md') || lower.endsWith('.markdown')
  ? 'md'
  : (head.startsWith('<?xml') ? 'xml' : (head.startsWith('{') || head.startsWith('[') ? 'json' : (name ? 'html' : 'md')))
const truncated = raw.length > maxChars
return {
  ok: true,
  error: '',
  fileId: fileId,
  parentId: parentId,
  name: name,
  path: path,
  format: format,
  oldBody: truncated ? raw.slice(0, maxChars) : raw,
  totalChars: raw.length,
  truncated: truncated,
}
`
}

/** `append_write`: one `push` with `req_from=save` and the full new body. */
export function appendWriteBody(fileId, parentId, name, body) {
  return `
const fileId = ${literal(fileId)}
const parentId = ${literal(parentId)}
const name = ${literal(name)}
const body = ${literal(body)}
const nowMs = Date.now()
const out = await pushSync({
  fileId: fileId,
  parentId: parentId,
  name: name,
  domain: 1,
  rootVersion: -1,
  createTime: nowMs,
  modifyTime: nowMs,
  bodyString: body,
  transactionId: randomHex(32),
  transactionTime: nowMs,
  req_from: 'save',
})
if (!out.ok) {
  return { ok: false, error: out.error, fileId: fileId, chars: body.length }
}
return { ok: true, error: '', fileId: fileId, chars: body.length }
`
}

/**
 * The tiny "is this tab logged in?" probe.
 *
 * Deliberately smaller than the action scripts and **without** the shared
 * preamble: it is the first thing a user runs, so it has to be cheap to read.
 * It reports cookie *presence* only - never a value.
 */
export function readyBody() {
  return `
const all = String((typeof document !== 'undefined' && document.cookie) || '')
const hit = all.match(/(?:^|;\\s*)YNOTE_CSTK=([^;]+)/)
if (!hit) {
  return { ok: false, page: 'note.youdao.com', loggedIn: false, cstkPresent: false, rootId: '', note: '还没登录：先在这个标签页打开 https://note.youdao.com 手动登录（扫码/验证码），登录完再跑一次这段脚本' }
}
let cstk = hit[1]
try {
  cstk = decodeURIComponent(cstk)
} catch (error) {
  // Keep the raw value; it is only used to sign this request.
}
let res
try {
  res = await fetch('/yws/api/personal/file?method=getByPath&keyfrom=web&entire=true&cstk=' + encodeURIComponent(cstk) + '&path=%2F')
} catch (error) {
  return { ok: false, page: 'note.youdao.com', loggedIn: false, cstkPresent: true, rootId: '', note: '网络请求失败：' + String((error && error.message) || error) }
}
const status = Number((res && res.status) || 0)
let text = ''
try {
  text = String(await res.text())
} catch (error) {
  text = ''
}
if (!(status >= 200 && status < 300)) {
  return { ok: false, page: 'note.youdao.com', loggedIn: false, cstkPresent: true, rootId: '', note: 'HTTP ' + status + '：会话可能已过期，请重新登录' }
}
let rootId = ''
try {
  const json = JSON.parse(text)
  const entry = (json && json.fileEntry) || (json && json.entries && json.entries[0] && json.entries[0].fileEntry) || null
  rootId = entry && typeof entry.id === 'string' ? entry.id : ''
} catch (error) {
  rootId = ''
}
const failed = /"success"\\s*:\\s*false/.test(text)
const loggedIn = !failed && (rootId !== '' || /"success"\\s*:\\s*true/.test(text))
return {
  ok: loggedIn,
  page: 'note.youdao.com',
  loggedIn: loggedIn,
  cstkPresent: true,
  rootId: rootId,
  note: loggedIn ? '已登录：这个页面可以用来跑 youdao_session_script 生成的脚本' : '有 cookie 但读不到根目录：会话可能已过期，请重新登录',
}
`
}
