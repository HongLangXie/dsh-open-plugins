/**
 * The one place that talks to GitHub over HTTP.
 *
 * Chosen protocol: **REST API v3** (what `api.github.com` serves) with a
 * **Bearer PAT**, `X-GitHub-Api-Version: 2022-11-28`, and an honest
 * `User-Agent` (GitHub rejects requests without one). GitHub Enterprise uses the
 * same headers against `https://host/api/v3`.
 *
 * Rules that hold for every call made from here:
 *   - a deadline always exists (`AbortSignal.timeout`, 30s unless overridden);
 *   - redirects are refused, so a token can never follow a 302 to another host;
 *   - rate limiting is **recognised**, not reported as a generic 403: the reset
 *     time is part of the error, because "try later" without a time is useless;
 *   - every failure becomes a `GitHubError` with a stable `code`, a diagnosable
 *     message, and a **truncated, redacted** response excerpt (with the exact
 *     token scrubbed, on top of the pattern rules).
 */
import { BODY_EXCERPT_LIMIT, maskExact, redact, redactUrl, truncate } from './redact.js'
import { clampTimeoutMs, DEFAULT_TIMEOUT_MS } from './settings.js'

/** Pinned API version: GitHub warns on every request when this is missing. */
export const API_VERSION = '2022-11-28'

/** GitHub requires a User-Agent; a nameless curl-ish agent is refused outright. */
export const USER_AGENT = 'dsh-plugin-github'

/** Stable failure codes; tests and callers match on these, not on message text. */
export const GitHubErrorCodes = Object.freeze([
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
  'invalid-argument',
])

export class GitHubError extends Error {
  /**
   * @param {string} code one of GitHubErrorCodes
   * @param {string} message already redacted
   * @param {{ status?: number, method?: string, url?: string, hint?: string, resetAt?: string | null }} [details]
   */
  constructor(code, message, details = {}) {
    super(redact(message))
    this.name = 'GitHubError'
    this.code = code
    this.status = details.status ?? null
    this.method = details.method ?? null
    this.url = details.url ? redactUrl(details.url) : null
    this.hint = details.hint ? redact(details.hint) : null
    this.resetAt = details.resetAt ?? null
  }
}

/**
 * The four headers GitHub asks for, plus the token when there is one. Pure, so
 * the test suite can pin the contract down exactly.
 * @param {unknown} token
 * @returns {Record<string, string>}
 */
export function authHeaders(token) {
  const value = typeof token === 'string' ? token.trim() : ''
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': API_VERSION,
    'User-Agent': USER_AGENT,
  }
  if (value) headers.Authorization = `Bearer ${value}`
  return headers
}

/**
 * Read one response header. Real `fetch` gives a `Headers` object; the test
 * doubles hand over a plain object, and both must work (header names are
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

function toInt(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? Math.trunc(number) : null
}

/**
 * Parse the rate-limit headers into something a caller can act on.
 *
 * GitHub answers a primary limit with 403 + `x-ratelimit-remaining: 0`; a
 * secondary limit with 403 (or 429) + `retry-after`. Both need a reset time.
 * @param {unknown} headers
 * @param {number} [now] injected clock, so the test can pin the arithmetic
 */
export function rateLimitOf(headers, now = Date.now()) {
  const limit = toInt(readHeader(headers, 'x-ratelimit-limit'))
  const remaining = toInt(readHeader(headers, 'x-ratelimit-remaining'))
  const resetSeconds = toInt(readHeader(headers, 'x-ratelimit-reset'))
  const retryAfter = toInt(readHeader(headers, 'retry-after'))
  const resetAtMs = retryAfter !== null && retryAfter >= 0 ? now + retryAfter * 1000
    : resetSeconds !== null ? resetSeconds * 1000 : null
  return {
    limit,
    remaining,
    retryAfterSeconds: retryAfter,
    resetAtMs,
    exceeded: remaining === 0 || retryAfter !== null,
  }
}

/**
 * A reset time a human can use: the instant, plus how far away it is.
 * @param {number | null} resetAtMs
 * @param {number} [now]
 * @returns {string | null}
 */
export function formatResetTime(resetAtMs, now = Date.now()) {
  if (!Number.isFinite(resetAtMs)) return null
  const iso = new Date(resetAtMs).toISOString()
  const seconds = Math.round((resetAtMs - now) / 1000)
  if (seconds <= 0) return `${iso}（已到重置时间，可以直接重试）`
  if (seconds < 90) return `${iso}（约 ${seconds} 秒后）`
  return `${iso}（约 ${Math.round(seconds / 60)} 分钟后）`
}

/**
 * One short clause describing the quota state, for both errors and `whoami`.
 * @param {{ limit?: number | null, remaining?: number | null, resetAtMs?: number | null }} rate
 * @param {number} [now]
 */
export function describeRateLimit(rate, now = Date.now()) {
  const parts = []
  if (rate?.remaining !== null && rate?.remaining !== undefined) {
    const limit = rate?.limit === null || rate?.limit === undefined ? '?' : rate.limit
    parts.push(`剩余额度 ${rate.remaining}/${limit}`)
  }
  const reset = formatResetTime(rate?.resetAtMs ?? null, now)
  if (reset) parts.push(`重置时间 ${reset}`)
  return parts.join('，')
}

/** HTTP status -> stable code (rate limiting wins over the generic 403). */
export function codeForStatus(status, rate) {
  if (status === 429) return 'rate-limited'
  if (status === 401) return 'http-401'
  if (status === 404) return 'http-404'
  if (status === 422) return 'http-422'
  if (status === 403) return rate?.exceeded ? 'rate-limited' : 'http-403'
  if (status >= 500) return 'http-5xx'
  return 'http-4xx'
}

/** One-line "what to do about it" per code. Never names a credential. */
export const HINTS = Object.freeze({
  'http-401': 'PAT 无效或已过期/被撤销：用 github_account_add 重新存一次（只写不读回）',
  'http-403': '认证通过了，但这个 PAT 没有这项权限（classic 看 scope，fine-grained 看仓库权限与 Issues/Contents/Actions）',
  'http-404': '仓库/issue 不存在，或这个 PAT 看不到它（私有仓库缺 repo 权限时会返回 404）',
  'http-422': 'GitHub 认为这次请求本身不合法：多半是参数问题（标题为空、标签不存在、number 不是 issue 号）',
  'http-4xx': 'GitHub 认为这次请求不合法，检查 owner/repo、number 与参数',
  'http-5xx': 'GitHub 服务端出错，稍后重试',
  'rate-limited': '调用额度用完了：等到重置时间再试，或换一个账户（account 参数）',
  'invalid-json': '对方返回的不是 JSON，可能地址指向了别的东西（apiBase 要指向 API 根，不是网页）',
})

function excerpt(text, secrets) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return truncate(maskExact(flat, secrets, BODY_EXCERPT_LIMIT + 100), BODY_EXCERPT_LIMIT)
}

/**
 * Perform one GitHub REST call.
 *
 * @param {object} options
 * @param {string} options.apiBase  e.g. `https://api.github.com`
 * @param {string} [options.token]  PAT; only ever travels in the header
 * @param {string} [options.method]
 * @param {string} options.path     `/repos/owner/name/issues`
 * @param {Record<string, string | number | null | undefined>} [options.query]
 * @param {unknown} [options.body]  JSON-serialisable request body
 * @param {number} [options.timeoutMs]
 * @param {typeof fetch} [options.fetchImpl] injected in tests
 * @param {string} [options.what]   short human label for error messages
 * @returns {Promise<{ data: any, status: number, rate: object }>}
 */
export async function githubRequest(options) {
  const {
    apiBase,
    token,
    headers = {},
    method = 'GET',
    path: route,
    query,
    body,
    timeoutMs,
    fetchImpl = globalThis.fetch,
    what = '请求',
  } = options ?? {}

  if (!apiBase) throw new GitHubError('unconfigured', `github: 还没有 apiBase，无法${what}`)
  if (typeof fetchImpl !== 'function') {
    throw new GitHubError('network', 'github: 当前运行时没有 fetch 可用（需要 Node 20+）')
  }

  const secret = typeof token === 'string' ? token.trim() : ''
  const url = new URL(`${apiBase.replace(/\/+$/, '')}${route}`)
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === '') continue
    url.searchParams.set(key, String(value))
  }
  const urlText = url.toString()
  const deadline = clampTimeoutMs(timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const signal = AbortSignal.timeout(deadline)
  const init = {
    method,
    headers: {
      ...authHeaders(secret),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    // Refuse redirects: a 302 must not carry the Authorization header elsewhere.
    redirect: 'error',
    signal,
  }
  if (body !== undefined) init.body = JSON.stringify(body)

  let response
  try {
    response = await fetchImpl(urlText, init)
  } catch (error) {
    throw toTransportError(error, { method, url: urlText, what, timeoutMs: deadline, secrets: [secret] })
  }

  const rate = rateLimitOf(response?.headers)
  const text = await readTextSafely(response, { method, url: urlText, what, secrets: [secret] })
  // The status check must come first: a failure is never a result, and some
  // failures come back with an empty body.
  if (!response.ok) {
    throw httpError(response.status, {
      method, url: urlText, what, bodyText: text, parsed: tryParseJson(text), rate, secrets: [secret],
    })
  }
  if (response.status === 204 || text.trim() === '') return { data: null, status: response.status, rate }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new GitHubError('invalid-json', `github: ${what}返回的不是 JSON（HTTP ${response.status}）：${excerpt(text, [secret])}`, {
      status: response.status, method, url: urlText, hint: HINTS['invalid-json'],
    })
  }
  return { data: parsed, status: response.status, rate }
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
    return new GitHubError('timeout', `github: ${what}超时（${timeoutMs}ms 上限已到）`, {
      method, url, hint: 'GitHub 太慢或网络不通；可以给本次调用传 timeoutMs 调大上限，或先确认 apiBase 能打开',
    })
  }
  const raw = maskExact(String(error?.message ?? error), secrets)
  return new GitHubError('network', `github: ${what}连不上：${raw}`, {
    method, url, hint: '检查网络/代理/apiBase；错误信息已脱敏，不含 token',
  })
}

async function readTextSafely(response, { method, url, what, secrets }) {
  try {
    return await response.text()
  } catch (error) {
    throw new GitHubError('network', `github: 读${what}响应失败：${maskExact(String(error?.message ?? error), secrets)}`, { method, url })
  }
}

function httpError(status, { method, url, what, bodyText, parsed, rate, secrets }) {
  const code = codeForStatus(status, rate)
  const detail = describeErrorBody(parsed, secrets) || excerpt(bodyText ?? '', secrets)
  const suffix = detail ? `：${detail}` : ''

  if (code === 'rate-limited') {
    const reset = formatResetTime(rate?.resetAtMs ?? null)
    const quota = describeRateLimit(rate)
    const when = reset ? `重置时间 ${reset}` : 'GitHub 没有给出重置时间（次要限流通常是几十秒到几分钟）'
    return new GitHubError(
      code,
      `github: ${what}被 GitHub 限流（HTTP ${status}）${quota ? `，${quota}` : ''}。${when}`,
      {
        status, method, url, resetAt: Number.isFinite(rate?.resetAtMs) ? new Date(rate.resetAtMs).toISOString() : null,
        hint: HINTS['rate-limited'],
      },
    )
  }
  return new GitHubError(code, `github: ${what}失败（HTTP ${status}）${suffix}`, {
    status, method, url, hint: HINTS[code],
  })
}

/**
 * GitHub error bodies are `{ message, documentation_url, errors: [...] }`.
 * Lift the `message` only - dumping the whole body is how unrelated secrets end
 * up in a session log.
 */
function describeErrorBody(parsed, secrets) {
  if (!parsed || typeof parsed !== 'object') return ''
  const message = typeof parsed.message === 'string' ? parsed.message : ''
  if (!message) return ''
  const fields = Array.isArray(parsed.errors)
    ? parsed.errors
      .slice(0, 3)
      .map((item) => (typeof item === 'string' ? item : item?.message ?? item?.code ?? ''))
      .filter((item) => typeof item === 'string' && item)
      .join('; ')
    : ''
  return maskExact(`${message}${fields ? `（${fields}）` : ''}`, secrets, BODY_EXCERPT_LIMIT)
}
