/**
 * The one place that talks to Yuque over HTTP.
 *
 * Chosen protocol (see docs/设计/yuque.md): the official **OpenAPI v2** at
 * `https://www.yuque.com/api/v2`, authenticated with a **personal access token**
 * in the `X-Auth-Token` header. No cookie, no browser, no device slot.
 *
 * Rules that hold for every call made from here:
 *   - a deadline always exists (`AbortSignal.timeout`, 30s unless overridden);
 *   - redirects are refused, so the token can never follow a 302 to another host;
 *   - rate limiting is **recognised**: Yuque answers 429, and "try later" without
 *     a time is useless, so the wait is part of the message;
 *   - every failure becomes a `YuqueError` with a stable `code`, a diagnosable
 *     message, and a **truncated, redacted** response excerpt (with the exact
 *     token scrubbed, on top of the pattern rules).
 */
import { BODY_EXCERPT_LIMIT, maskExact, redact, redactUrl, truncate } from './redact.js'
import { clampTimeoutMs, DEFAULT_TIMEOUT_MS } from './settings.js'

/** The documented API root. Fixed on purpose: there is one Yuque. */
export const API_BASE = 'https://www.yuque.com/api/v2'

/** Stable failure codes; tests and callers match on these, not on message text. */
export const YuqueErrorCodes = Object.freeze([
  'unconfigured',
  'timeout',
  'network',
  'rate-limited',
  'http-401',
  'http-403',
  'http-404',
  'http-422',
  'http-4xx',
  'http-5xx',
  'invalid-json',
  'invalid-response',
])

export class YuqueError extends Error {
  /**
   * @param {string} code one of YuqueErrorCodes
   * @param {string} message already redacted
   * @param {{ status?: number, method?: string, url?: string, hint?: string, retryAfterSeconds?: number | null }} [details]
   */
  constructor(code, message, details = {}) {
    super(redact(message))
    this.name = 'YuqueError'
    this.code = code
    this.status = details.status ?? null
    this.method = details.method ?? null
    this.url = details.url ? redactUrl(details.url) : null
    this.hint = details.hint ? redact(details.hint) : null
    this.retryAfterSeconds = details.retryAfterSeconds ?? null
  }
}

/**
 * The two headers every request carries. Pure, so the test suite can pin the
 * contract down exactly: Yuque reads the token from `X-Auth-Token`, **not** from
 * `Authorization: Bearer`.
 * @param {unknown} token
 * @returns {Record<string, string>}
 */
export function authHeaders(token) {
  const value = typeof token === 'string' ? token.trim() : ''
  const headers = { Accept: 'application/json' }
  if (value) headers['X-Auth-Token'] = value
  return headers
}

/**
 * Encode one URL path segment. `encodeURIComponent` leaves `!'()*` alone, which
 * is fine in a path segment; it correctly escapes `/`, spaces and any CJK slug.
 * @param {unknown} value
 */
export function encodeSegment(value) {
  return encodeURIComponent(typeof value === 'string' ? value : String(value ?? ''))
}

/**
 * Encode a knowledge-base namespace (`login/repo-name`) into a path.
 *
 * The slash is a **separator**, not data: encoding the whole string would send
 * `login%2Frepo` and every repo endpoint would answer 404. Each segment is
 * encoded on its own, the separators are put back.
 *
 * @param {unknown} namespace
 * @returns {string} '' when the namespace cannot be used
 */
export function encodeNamespace(namespace) {
  const text = typeof namespace === 'string' ? namespace.trim().replace(/^\/+|\/+$/g, '') : ''
  if (!text) return ''
  return text.split('/').map(encodeURIComponent).join('/')
}

/**
 * Read one response header. Real `fetch` gives a `Headers` object; the test
 * doubles hand over a plain object, and both must work (names are
 * case-insensitive either way).
 * @param {unknown} headers
 * @param {string} name
 * @returns {string | null}
 */
export function readHeader(headers, name) {
  if (!headers) return null
  const lower = name.toLowerCase()
  if (typeof headers.get === 'function') {
    const value = headers.get(lower) ?? headers.get(name)
    return value === undefined || value === null ? null : String(value)
  }
  if (typeof headers !== 'object') return null
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value === undefined || value === null ? null : String(value)
  }
  return null
}

/**
 * How long Yuque asked us to wait. `Retry-After` is seconds (or an HTTP date);
 * when the header is missing the caller gets `null` and says so honestly.
 * @param {unknown} headers
 * @param {number} [now]
 * @returns {number | null} whole seconds
 */
export function retryAfterSecondsOf(headers, now = Date.now()) {
  const raw = readHeader(headers, 'retry-after')
  if (raw === null) return null
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds))
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return null
  return Math.max(0, Math.round((at - now) / 1000))
}

/** HTTP status -> stable code. */
export function codeForStatus(status) {
  if (status === 429) return 'rate-limited'
  if (status === 401) return 'http-401'
  if (status === 403) return 'http-403'
  if (status === 404) return 'http-404'
  if (status === 422) return 'http-422'
  if (status >= 500) return 'http-5xx'
  return 'http-4xx'
}

/** One-line "what to do about it" per code. Never names a credential. */
export const HINTS = Object.freeze({
  'http-401': '令牌无效或已过期：去语雀网页 设置 → 令牌 重新生成一个，再用 yuque_token_set 存一次（只写不读回）',
  'http-403': '这个知识库你没权限：确认 namespace 是 login/repo-name，且这个账号是成员（免费版对私有库也有上限）',
  'http-404': 'namespace 或 slug 不对：先用 yuque_repos 看知识库的真实 namespace，再用 yuque_docs 看文档 slug',
  'http-422': '语雀认为这次请求本身不合法：多半是参数问题（标题为空、format 不是 markdown、slug 撞车）',
  'http-4xx': '语雀认为这次请求不合法，检查 namespace / 文档 id 与参数',
  'http-5xx': '语雀服务端出错，稍后重试；连续出现就去语雀状态页看看',
  'rate-limited': '被限流了：降低并发（本插件默认串行 + 300ms 间隔），或等到提示的时间再试',
  'invalid-json': '对方返回的不是 JSON，可能地址指向了别的东西（反代返回了登录页？）',
})

function excerpt(text, secrets) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return truncate(maskExact(flat, secrets, BODY_EXCERPT_LIMIT + 100), BODY_EXCERPT_LIMIT)
}

/**
 * Perform one Yuque API v2 call.
 *
 * @param {object} options
 * @param {string} [options.apiBase] defaults to {@link API_BASE}
 * @param {string} [options.token] personal access token; only ever a header
 * @param {string} [options.method]
 * @param {string} options.path    `/repos/login%2Frepo/docs` (already encoded)
 * @param {unknown} [options.body] JSON-serialisable request body
 * @param {number} [options.timeoutMs]
 * @param {typeof fetch} [options.fetchImpl] injected in tests
 * @param {string} [options.what]   short human label for error messages
 * @returns {Promise<any>} parsed JSON, or `null` for 204 / empty body
 */
export async function yuqueRequest(options) {
  const {
    apiBase = API_BASE,
    token,
    headers = {},
    method = 'GET',
    path: route,
    body,
    timeoutMs,
    fetchImpl = globalThis.fetch,
    what = '请求',
  } = options ?? {}

  if (typeof fetchImpl !== 'function') {
    throw new YuqueError('network', 'yuque: 当前运行时没有 fetch 可用（需要 Node 20+）')
  }
  if (!route) throw new YuqueError('invalid-response', `yuque: 内部错误：${what}缺少路径`)

  const secret = typeof token === 'string' ? token.trim() : ''
  const url = `${String(apiBase).replace(/\/+$/, '')}${route.startsWith('/') ? route : `/${route}`}`
  const deadline = clampTimeoutMs(timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const init = {
    method,
    headers: {
      ...authHeaders(secret),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    // Refuse redirects: a 302 must not carry the token elsewhere.
    redirect: 'error',
    signal: AbortSignal.timeout(deadline),
  }
  if (body !== undefined) init.body = JSON.stringify(body)

  let response
  try {
    response = await fetchImpl(url, init)
  } catch (error) {
    throw toTransportError(error, { method, url, what, timeoutMs: deadline, secrets: [secret] })
  }

  const text = await readTextSafely(response, { method, url, what, secrets: [secret] })
  // The status check must come first: a failure is never a result, and some
  // failures come back with an empty body.
  if (!response.ok) {
    throw httpError(response.status, {
      method, url, what, bodyText: text, parsed: tryParseJson(text), headers: response?.headers, secrets: [secret],
    })
  }
  if (response.status === 204 || text.trim() === '') return null

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new YuqueError('invalid-json', `yuque: ${what}返回的不是 JSON（HTTP ${response.status}）：${excerpt(text, [secret])}`, {
      status: response.status, method, url, hint: HINTS['invalid-json'],
    })
  }
  return parsed
}

/** Parse a body without caring why it failed; `undefined` means "not JSON". */
function tryParseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function toTransportError(error, { method, url, what, timeoutMs, secrets }) {
  const name = String(error?.name ?? '')
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new YuqueError('timeout', `yuque: ${what}超时（${timeoutMs}ms 上限已到）`, {
      method, url, hint: '语雀太慢或网络不通；可以调大 timeoutMs，或先确认 www.yuque.com 能打开',
    })
  }
  const raw = maskExact(String(error?.message ?? error), secrets)
  return new YuqueError('network', `yuque: ${what}连不上：${raw}`, {
    method, url, hint: '检查网络/代理；错误信息已脱敏，不含令牌',
  })
}

async function readTextSafely(response, { method, url, what, secrets }) {
  try {
    return await response.text()
  } catch (error) {
    throw new YuqueError('network', `yuque: 读${what}响应失败：${maskExact(String(error?.message ?? error), secrets)}`, { method, url })
  }
}

function httpError(status, { method, url, what, bodyText, parsed, headers, secrets }) {
  const code = codeForStatus(status)
  const detail = describeErrorBody(parsed, secrets) || excerpt(bodyText ?? '', secrets)
  const suffix = detail ? `：${detail}` : ''

  if (code === 'rate-limited') {
    const seconds = retryAfterSecondsOf(headers)
    const wait = seconds === null
      ? '语雀没有给出等待秒数（经验上是几十秒到几分钟）'
      : seconds <= 0 ? '等待时间已到，可以直接重试' : `等 ${seconds} 秒后再试`
    return new YuqueError(code, `yuque: ${what}被语雀限流（HTTP 429）。${wait}`, {
      status, method, url, retryAfterSeconds: seconds, hint: HINTS['rate-limited'],
    })
  }
  return new YuqueError(code, `yuque: ${what}失败（HTTP ${status}）${suffix}`, {
    status, method, url, hint: HINTS[code],
  })
}

/**
 * Yuque error bodies are `{ status, message }` (e.g. `{"status":401,
 * "message":"Unauthorized"}`). Lift the `message` only - dumping the whole body
 * is how unrelated secrets end up in a session log.
 */
function describeErrorBody(parsed, secrets) {
  if (!parsed || typeof parsed !== 'object') return ''
  const message = typeof parsed.message === 'string' ? parsed.message : ''
  const detail = typeof parsed.errors === 'string' ? parsed.errors : ''
  const text = [message, detail].filter(Boolean).join('; ')
  return text ? maskExact(text, secrets, BODY_EXCERPT_LIMIT) : ''
}
