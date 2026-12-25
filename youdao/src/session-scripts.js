/**
 * The text that every browser-session script carries: JSON-safe literal
 * injection, the wrapper shape, and the shared in-page helpers.
 *
 * This module holds **script source as strings**, which is why it lives apart
 * from session.js (the API) and session-bodies.js (the actions): each file then
 * stays readable and inside the 600-line limit.
 *
 * Rules for everything in `PREAMBLE`:
 *   - no template placeholders: caller values enter in the action bodies;
 *   - no backticks: the whole thing is embedded in a JS template literal here;
 *   - no dependency on this plugin: the code runs inside note.youdao.com.
 */

/**
 * The only way a caller value is allowed into a script.
 *
 * `JSON.stringify` escapes quotes, backslashes, newlines and U+2028/2029, so a
 * title containing `"` / `\` / `</script>` / an emoji stays one string literal.
 * Hand-built concatenation is exactly the injection hole this rules out.
 * @param {unknown} value
 */
export const literal = (value) => JSON.stringify(value === undefined || value === null ? '' : value)

/** Function body -> the expression shape `browser_evaluate` expects. */
export function wrap(body) {
  return `return await (async () => {\n${body.trim()}\n})()`
}

/** In-page plumbing shared by every action: cookie lookup, fetch, envelopes. */
export const PREAMBLE = `
const cstk = (() => {
  const all = String((typeof document !== 'undefined' && document.cookie) || '')
  for (const part of all.split(';')) {
    const at = part.indexOf('=')
    if (at < 0) continue
    if (part.slice(0, at).trim() === 'YNOTE_CSTK') return dec(part.slice(at + 1).trim())
  }
  return ''
})()
const FILE_API = '/yws/api/personal/file'
const SYNC_API = '/yws/api/personal/sync'
const LOGIN_HINT = '这个标签页里的有道云会话看起来已过期：请重新打开 https://note.youdao.com 手动登录（扫码/验证码）后再试'
function dec(value) {
  try {
    return decodeURIComponent(value)
  } catch (error) {
    return value
  }
}
function queryOf(extra) {
  const base = 'keyfrom=web&cstk=' + encodeURIComponent(cstk)
  return extra ? base + '&' + extra : base
}
function formBody(fields) {
  const body = new URLSearchParams()
  for (const key of Object.keys(fields)) {
    const value = fields[key]
    body.set(key, value === undefined || value === null ? '' : String(value))
  }
  return body.toString()
}
function isoOf(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms < 1e12 ? ms * 1000 : ms)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}
function joinPath(dir, name) {
  const left = String(dir === undefined || dir === null ? '/' : dir).replace(/\\/+$/, '')
  return left === '' ? '/' + name : left + '/' + name
}
function lastSegmentOf(path) {
  const clean = String(path === undefined || path === null ? '/' : path).replace(/\\/+$/, '')
  return clean === '' ? '' : clean.slice(clean.lastIndexOf('/') + 1)
}
function apiFailure(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return ''
  const error = json.error
  if (json.success !== false) {
    return typeof error === 'string' && error ? '接口返回 error：' + error : ''
  }
  if (typeof error === 'string' && error) return error
  if (error && typeof error === 'object') return String(error.message || error.msg || error.code || 'success=false')
  return String(json.message || '接口返回 success=false')
}
function entryOf(candidate) {
  const entry = (candidate && candidate.fileEntry) || candidate
  if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id) return null
  return {
    id: entry.id,
    name: typeof entry.name === 'string' ? entry.name : '',
    isDir: entry.dir === true || entry.dir === 1 || entry.isDir === true || entry.isDir === 1,
    modifiedAt: isoOf(entry.modifyTimeForSort || entry.modifyTime || entry.mtime),
  }
}
function entriesOf(json) {
  const out = []
  const seen = Object.create(null)
  const push = (candidate) => {
    const entry = entryOf(candidate)
    if (!entry || seen[entry.id]) return
    seen[entry.id] = 1
    out.push(entry)
  }
  if (json && typeof json === 'object') {
    if (Array.isArray(json.entries)) for (const item of json.entries) push(item)
    if (Array.isArray(json.fileEntries)) for (const item of json.fileEntries) push(item)
    if (json.fileEntry) push(json.fileEntry)
  }
  return out
}
async function req(url, init) {
  let res
  try {
    res = await fetch(url, init)
  } catch (error) {
    return { ok: false, error: '网络请求失败：' + String((error && error.message) || error) }
  }
  const status = Number((res && res.status) || 0)
  let text = ''
  try {
    text = String(await res.text())
  } catch (error) {
    return { ok: false, error: '读取响应失败（HTTP ' + status + '）', status: status }
  }
  if (!(status >= 200 && status < 300)) {
    return { ok: false, error: 'HTTP ' + status + '：' + text.slice(0, 200), status: status }
  }
  const head = text.trimStart().slice(0, 60).toLowerCase()
  if (head.startsWith('<!doctype') || head.startsWith('<html')) {
    return { ok: false, error: LOGIN_HINT, status: status }
  }
  return { ok: true, status: status, text: text }
}
async function reqJson(url, init) {
  const out = await req(url, init)
  if (!out.ok) return out
  let json
  try {
    json = JSON.parse(out.text)
  } catch (error) {
    return { ok: false, error: '返回的不是 JSON（可能被引到了登录页）：' + out.text.slice(0, 120), status: out.status }
  }
  return { ok: true, status: out.status, text: out.text, json: json }
}
async function resolveOne(path) {
  const url = FILE_API + '?method=getByPath&entire=true&' + queryOf('path=' + encodeURIComponent(path))
  const out = await reqJson(url)
  if (!out.ok) return out
  const failed = apiFailure(out.json)
  if (failed) return { ok: false, error: '接口拒绝：' + failed }
  const entries = entriesOf(out.json)
  if (!entries.length) return { ok: false, error: '没在「' + path + '」找到条目（路径写错了，或那里是空的）' }
  const wanted = lastSegmentOf(path)
  const picked = (wanted ? entries.filter((item) => item.name === wanted)[0] : null) || entries[0]
  return { ok: true, entry: picked, entries: entries }
}
async function listChildren(dirId) {
  const url = FILE_API + '/' + encodeURIComponent(dirId)
    + '?all=true&f=true&len=9999&sort=1&isReverse=false&method=listPageByParentId&' + queryOf('')
  const out = await reqJson(url)
  if (!out.ok) return out
  const failed = apiFailure(out.json)
  if (failed) return { ok: false, error: '接口拒绝：' + failed }
  return { ok: true, entries: entriesOf(out.json) }
}
async function downloadBody(fileId) {
  const out = await req(SYNC_API + '?method=download&_appName=ynote&_platform=web&' + queryOf(''), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: formBody({ fileId: fileId, version: -1, convert: true, editorType: 1, read: true, cstk: cstk }),
  })
  if (!out.ok) return out
  const text = out.text
  if (text.trim().startsWith('{') && text.length < 4000) {
    try {
      const failed = apiFailure(JSON.parse(text))
      if (failed) return { ok: false, error: '读正文被拒绝：' + failed }
    } catch (error) {
      // A note body that merely starts with "{" is not an envelope.
    }
  }
  return { ok: true, text: text }
}
async function pushSync(fields) {
  const form = { tags: '', resources: '' }
  for (const key of Object.keys(fields)) form[key] = fields[key]
  form.cstk = cstk
  const out = await req(SYNC_API + '?method=push&' + queryOf(''), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: formBody(form),
  })
  if (!out.ok) return out
  const text = out.text.trim()
  if (text.startsWith('{')) {
    try {
      const failed = apiFailure(JSON.parse(text))
      if (failed) return { ok: false, error: '接口拒绝：' + failed }
    } catch (error) {
      // Pushed fine, answered with something that is not an envelope.
    }
  }
  return { ok: true, text: text.slice(0, 200) }
}
function randomHex(length) {
  let out = ''
  if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
    const buffer = new Uint8Array(Math.ceil(length / 2))
    crypto.getRandomValues(buffer)
    for (let index = 0; index < buffer.length; index += 1) out += ('0' + buffer[index].toString(16)).slice(-2)
  } else {
    while (out.length < length) out += Math.floor(Math.random() * 16).toString(16)
  }
  return out.slice(0, length)
}
`
