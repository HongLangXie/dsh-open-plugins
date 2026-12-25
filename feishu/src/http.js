/**
 * feishu/http.js — HTTP layer for the Feishu (Lark) open platform.
 *
 * Zero dependencies (node: built-ins only). Behaviour that matters:
 *
 * - Requests are strictly serial: at most one in flight, and consecutive
 *   requests start at least `intervalMs` apart (default 300ms) so we do not
 *   trip the platform rate limiter. `now` / `sleep` are injectable so tests
 *   can prove the spacing without really waiting.
 * - The bearer token comes from `getToken()`; it never appears in a return
 *   value, a thrown error, or the captured `raw` payload (both are redacted).
 * - `redirect: 'error'` (never follow a redirect) and `AbortSignal.timeout`
 *   for the deadline.
 * - A response fails when the status is not 2xx OR when the JSON body carries
 *   `code !== 0` (the open platform reports most failures with HTTP 200).
 *   The thrown Error carries `{ code, status, message, scopes, raw }`.
 */

import { URLSearchParams } from 'node:url'

export const API_ROOT = 'https://open.feishu.cn/open-apis'

/** Open-platform codes we know how to explain in Chinese. */
export const ERROR_CODES = Object.freeze({
  99991672: { key: 'scope-missing', zh: '缺少权限 scope' },
  99991679: { key: 'unauthorized', zh: '无权限 / 未授权' },
  20064: { key: 'refresh-token-invalid', zh: 'refresh_token 失效，需要重新授权' },
  99992402: { key: 'invalid-param', zh: '参数 / 字段校验失败（多半是 id 类型不对）' },
})

/** Words that end up looking like scopes in a message but are not scopes. */
const SCOPE_STOPWORDS = new Set([
  'code', 'status', 'errno', 'error', 'http', 'https', 'url', 'uri', 'type',
  'msg', 'message', 'request', 'method', 'path', 'node', 'module', 'data',
  'en', 'zh', 'cn', 'datetime', 'json', 'scope', 'scopes',
])

const SCOPE_MENTION_RE = /scope(?:s)?[^A-Za-z0-9_]{0,6}([a-z0-9_][a-z0-9_.]*(?::[a-z0-9_.]+)+)/gi
const SCOPE_LIKE_RE = /([a-z0-9_]+(?::[a-z0-9_.]+)+)/gi
const APPLY_LINK_RE = /https?:\/\/[^\s"')<>，。；：]+/

function unique(list) {
  return [...new Set(list)]
}

/** True for a `namespace:name` shaped string that is plausibly a scope. */
function looksLikeScope(candidate) {
  const value = String(candidate ?? '')
  const head = value.split(':')[0]
  if (!head || SCOPE_STOPWORDS.has(head.toLowerCase())) return false
  const tail = value.slice(head.length + 1)
  if (!tail) return false
  // `code:99992402` style pairs are codes, not scopes.
  return /[a-z_]/i.test(tail)
}

/**
 * Pull permission scope names out of an error message.
 * Handles both `scope "docx:document:readonly"` and `缺少 scope：docx:document`.
 */
export function extractScopes(message) {
  const text = String(message ?? '')
  const found = []
  for (const match of text.matchAll(SCOPE_MENTION_RE)) found.push(match[1])
  for (const match of text.matchAll(SCOPE_LIKE_RE)) {
    let token = match[1]
    const head = token.split(':')[0].toLowerCase()
    if (head === 'scope' || head === 'scopes') token = token.slice(head.length + 1)
    found.push(token)
  }
  return unique(found.map((item) => String(item).toLowerCase()).filter(looksLikeScope))
}

/** First apply/console link in the message, or null. */
export function extractApplyLink(message) {
  const match = String(message ?? '').match(APPLY_LINK_RE)
  if (!match) return null
  return match[0].replace(/[.,;:)]+$/, '')
}

/** Replace every occurrence of a secret inside strings/arrays/objects. */
export function redactSecret(value, secret) {
  if (!secret) return value
  if (typeof value === 'string') return value.split(secret).join('[redacted]')
  if (Array.isArray(value)) return value.map((item) => redactSecret(item, secret))
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) out[key] = redactSecret(value[key], secret)
    return out
  }
  return value
}

function makeError({ code = null, status = null, message, token, raw = null }) {
  const safeMessage = redactSecret(String(message ?? '飞书接口返回错误'), token)
  const error = new Error(safeMessage)
  error.name = 'FeishuApiError'
  error.code = code === undefined ? null : code
  error.status = status === undefined ? null : status
  error.message = safeMessage
  error.scopes = extractScopes(safeMessage)
  error.raw = redactSecret(raw === undefined ? null : raw, token)
  return error
}

/** One Chinese sentence a human can act on. Never contains a token. */
export function describeError(error) {
  if (!error) return '未知错误'
  const code = error.code === undefined || error.code === null ? null : String(error.code)
  const base = String(error.message ?? '').trim()
  const where = error.status ? `HTTP ${error.status}` : '本地'
  switch (code) {
    case '99991672': {
      const scopes = Array.isArray(error.scopes) && error.scopes.length
        ? error.scopes
        : extractScopes(base)
      const link = extractApplyLink(base)
      const scopeText = scopes.length ? `缺少权限 scope：${scopes.join('、')}` : '缺少权限 scope'
      const linkText = link
        ? `申请链接：${link}`
        : '原响应里没有申请链接，请到飞书开放平台「权限管理」按上面的 scope 名申请并发布版本'
      return `飞书拒绝（code 99991672）：${scopeText}。${linkText}`
    }
    case '99991679':
      return `飞书拒绝（code 99991679）：无权限 / 未授权，用户令牌与目标资源不匹配或应用未获授权`
    case '20064':
      return '飞书拒绝（code 20064）：refresh_token 已失效，需要重新授权（重新走一次登录换取新令牌）'
    case '99992402':
      return '飞书拒绝（code 99992402）：参数 / 字段校验失败，多半是文档 id 类型不对（例如把搜索返回的 token 直接当 docx 文档 id 用），先用 resolveDoc 换成 obj_token'
    case 'doc-token-unresolved':
      return `无法把 token 解析成文档 id（doc-token-unresolved）：${base || '接口没有返回 obj_token'}`
    case 'token-unavailable':
      return `拿不到访问令牌：${base}`
    case 'timeout':
      return `请求超时：${base || '超过了设定的等待上限'}`
    case 'network':
      return `网络错误：${base || '请求没有发出去'}`
    case 'invalid-json':
      return `响应不是合法 JSON（${where}）：${base}`
    default: {
      const label = code ? `code ${code}` : '无错误码'
      return `飞书接口失败（${label}，${where}）：${base || '没有更多信息'}`
    }
  }
}

function buildUrl(path, query) {
  const raw = String(path ?? '')
  const base = /^https?:\/\//i.test(raw)
    ? raw
    : `${API_ROOT}${raw.startsWith('/') ? '' : '/'}${raw}`
  if (!query || typeof query !== 'object') return base
  const params = new URLSearchParams()
  for (const key of Object.keys(query)) {
    const value = query[key]
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const qs = params.toString()
  if (!qs) return base
  return `${base}${base.includes('?') ? '&' : '?'}${qs}`
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * @param {object} options
 * @param {() => string | Promise<string>} options.getToken  bearer token supplier
 * @param {Function} [options.fetchImpl]  fetch-compatible implementation
 * @param {number} [options.timeoutMs]    per-request deadline, default 20000
 * @param {number} [options.intervalMs]   minimum spacing between requests, default 300
 * @param {() => number} [options.now]    injectable clock, default Date.now
 * @param {(ms: number) => Promise<void>} [options.sleep]  injectable sleeper
 */
export function createHttp({
  getToken,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20000,
  intervalMs = 300,
  now = () => Date.now(),
  sleep = defaultSleep,
} = {}) {
  if (typeof getToken !== 'function') {
    throw new TypeError('createHttp 需要 getToken 函数（返回 user_access_token）')
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createHttp 需要可用的 fetch：请注入 fetchImpl')
  }

  let tail = Promise.resolve()
  let lastRequestAt = null

  /** Take the serial slot; returns a release function that must be called. */
  async function acquire() {
    const previous = tail
    let release
    tail = new Promise((resolve) => {
      release = resolve
    })
    await previous
    try {
      if (lastRequestAt !== null && intervalMs > 0) {
        const waitFor = intervalMs - (now() - lastRequestAt)
        if (waitFor > 0) await sleep(waitFor)
      }
      lastRequestAt = now()
      return release
    } catch (error) {
      release()
      throw error
    }
  }

  /**
   * Binary download (e.g. `/drive/v1/medias/{token}/download`). Same auth and rate limit as
   * `request`, but resolves to `{ bytes, contentType, status }` instead of parsed JSON.
   */
  async function requestBytes(path, options = {}) {
    const { query } = options ?? {}
    const release = await acquire()
    try {
      const token = await getToken()
      if (!token) throw makeError({ code: 'token-unavailable', message: '访问令牌为空（getToken 返回了空值）' })
      let response
      try {
        response = await fetchImpl(buildUrl(path, query), {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          redirect: 'follow',
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (cause) {
        const timedOut = cause && (cause.name === 'TimeoutError' || cause.name === 'AbortError')
        throw makeError({ code: timedOut ? 'timeout' : 'network', message: timedOut ? `超过 ${timeoutMs}ms 未返回` : `请求没有发出去：${cause && cause.message}`, token })
      }
      const status = Number(response && response.status)
      if (status >= 400) {
        throw makeError({ code: 'http', message: `HTTP ${status}（下载媒体失败）`, status })
      }
      const buffer = await response.arrayBuffer()
      const contentType = response.headers && typeof response.headers.get === 'function' ? String(response.headers.get('content-type') || '') : ''
      return { bytes: new Uint8Array(buffer), contentType, status }
    } finally {
      release()
    }
  }

  async function request(method, path, options = {}) {
    const { body, query, formData } = options ?? {}
    const release = await acquire()
    try {
      let token
      try {
        token = await getToken()
      } catch (cause) {
        throw makeError({
          code: 'token-unavailable',
          message: `取访问令牌失败：${cause && cause.message ? cause.message : cause}`,
        })
      }
      if (!token) {
        throw makeError({ code: 'token-unavailable', message: '访问令牌为空（getToken 返回了空值）' })
      }

      const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' }
      // multipart must NOT carry an explicit Content-Type: the boundary is generated by
      // the fetch implementation and has to match the body it just serialised.
      if (formData === undefined && body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8'
      const payloadBody = formData !== undefined ? formData : (body === undefined ? undefined : JSON.stringify(body))

      let response
      try {
        response = await fetchImpl(buildUrl(path, query), {
          method: String(method ?? 'GET').toUpperCase(),
          headers,
          body: payloadBody,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (cause) {
        const timedOut = cause && (cause.name === 'TimeoutError' || cause.name === 'AbortError')
        throw makeError({
          code: timedOut ? 'timeout' : 'network',
          message: timedOut
            ? `超过 ${timeoutMs}ms 未返回`
            : `请求没有发出去：${cause && cause.message ? cause.message : cause}`,
          token,
        })
      }

      const status = Number(response && response.status)
      const statusText = response && response.statusText ? String(response.statusText) : ''
      const text = typeof response?.text === 'function' ? await response.text() : ''
      let payload = null
      let parseFailed = false
      if (text) {
        try {
          payload = JSON.parse(text)
        } catch {
          parseFailed = true
        }
      }

      if (!response || response.ok !== true) {
        throw makeError({
          code: payload && payload.code !== undefined ? payload.code : null,
          status,
          message:
            (payload && (payload.msg || payload.message)) ||
            `HTTP ${status}${statusText ? ` ${statusText}` : ''}`,
          token,
          raw: payload ?? text,
        })
      }
      if (parseFailed) {
        throw makeError({
          code: 'invalid-json',
          status,
          message: `HTTP ${status} 的响应体不是 JSON`,
          token,
          raw: text,
        })
      }
      if (payload && payload.code !== undefined && payload.code !== null && Number(payload.code) !== 0) {
        throw makeError({
          code: payload.code,
          status,
          message: payload.msg || payload.message || '飞书接口返回失败',
          token,
          raw: payload,
        })
      }
      // Whole parsed body: callers read `payload.data` themselves.
      return payload
    } finally {
      release()
    }
  }

  return { request, requestBytes }
}