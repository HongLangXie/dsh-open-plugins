/**
 * The Youdao session cookie: input parsing and normalisation.
 *
 * Fact (verified against the web app and two MIT reference tools): Youdao has
 * **no username/password API** - the web login sits behind an image captcha, so
 * the only automatable credential is the browser session cookie, whose
 * `YNOTE_CSTK` value must also be sent as the `cstk` query parameter of every
 * request. `YNOTE_LOGIN` / `YNOTE_SESS` ride along in the `Cookie` header.
 *
 * Everything here is pure: no fs, no network, no logging. The parsed values are
 * secrets; callers must not put them into a tool result (see redact.js).
 */

/** The one cookie name this plugin cannot work without. */
export const CSTK_NAME = 'YNOTE_CSTK'

/** Cookie domain the session belongs to (readable part of "why do I need this"). */
export const COOKIE_DOMAIN = '.note.youdao.com'

/** Known names, in the order we emit them in the normalised header. */
export const KNOWN_ORDER = Object.freeze([
  'YNOTE_CSTK', 'YNOTE_LOGIN', 'YNOTE_SESS', 'YNOTE_PERS',
  'YNOTE_SESSID', 'YNOTE_TOKEN', 'YNOTE_USER',
])

/** A cookie name must be a plain token; anything else is dropped, not repaired. */
const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/

/** Where the cookie is taken from, spelled out once so every error can reuse it. */
export const HOW_TO_GET_COOKIE = [
  '浏览器里登录 note.youdao.com → F12 → Application（应用）→ Storage → Cookies → https://note.youdao.com',
  '把 YNOTE_CSTK、YNOTE_LOGIN、YNOTE_SESS 这三条复制出来，拼成 "YNOTE_CSTK=...; YNOTE_LOGIN=...; YNOTE_SESS=..."',
  '（只要是 k=v; k=v 或 JSON 都行；少了 YNOTE_CSTK 就用不了）',
].join('；')

/** Failure of the cookie *input* (not of the network). */
export class CookieError extends Error {
  /**
   * @param {string} message already safe to show (never contains a cookie value)
   */
  constructor(message) {
    super(message)
    this.name = 'CookieError'
    this.code = 'cookie-invalid'
  }
}

/**
 * Decode a percent-encoded cookie value; `YNOTE_LOGIN` holds the login name in
 * that form. A malformed sequence is returned as-is instead of throwing.
 * @param {unknown} value
 * @returns {string}
 */
export function decodeCookieValue(value) {
  const text = typeof value === 'string' ? value : ''
  if (!text) return ''
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/**
 * Turn anything the user might paste into `[name, value]` pairs.
 *
 * Accepted: a `Cookie: k=v; k=v` header, a bare `k=v; k=v` string (newlines as
 * separators too), a JSON object, or a JSON string of one. Anything that is not
 * `name=value` is skipped rather than throwing, except the "nothing usable at
 * all" case, which `parseCookieInput` reports.
 * @param {unknown} input
 * @returns {Array<[string, string]>}
 */
function collectPairs(input) {
  if (input === null || input === undefined) return []
  if (typeof input === 'object') {
    const pairs = []
    for (const [name, value] of Object.entries(input)) {
      if (value === null || value === undefined) continue
      pairs.push([String(name).trim(), String(value).trim()])
    }
    return pairs
  }
  let text = String(input).trim()
  if (!text) return []
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return collectPairs(parsed)
      }
    } catch {
      // Not JSON after all - fall through and read it as a header string.
    }
  }
  text = text.replace(/^\s*cookie\s*[:=]\s*/i, '')
  const pairs = []
  for (const part of text.split(/[;\n\r]+/)) {
    const piece = part.trim()
    if (!piece) continue
    const index = piece.indexOf('=')
    if (index <= 0) continue
    const name = piece.slice(0, index).trim()
    let value = piece.slice(index + 1).trim()
    // Values are sometimes pasted still wrapped in double quotes.
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    if (!NAME_PATTERN.test(name)) continue
    pairs.push([name, value])
  }
  return pairs
}

/**
 * Put the pairs into the canonical order: `YNOTE_CSTK` first (it is the one we
 * cannot lose), then the other known names, then anything else in input order.
 * A repeated name keeps its **last** value, which is what a browser would do.
 * @param {Array<[string, string]>} pairs
 * @returns {Map<string, string>}
 */
function normalizePairs(pairs) {
  const seen = new Map()
  for (const [name, value] of pairs) {
    if (!value) continue
    seen.set(name, value)
  }
  const ordered = new Map()
  for (const name of KNOWN_ORDER) {
    if (seen.has(name)) {
      ordered.set(name, seen.get(name))
      seen.delete(name)
    }
  }
  for (const [name, value] of seen) ordered.set(name, value)
  return ordered
}

/**
 * Parse and normalise a pasted cookie.
 *
 * @param {unknown} input header string / JSON object / JSON string
 * @returns {{ cookies: Record<string, string>, cookie: string, cstk: string, login: string, names: string[] }}
 * @throws {CookieError} when the input carries no `YNOTE_CSTK`. The message
 *   explains where to copy it from and **never echoes the input**.
 */
export function parseCookieInput(input) {
  const cookies = normalizePairs(collectPairs(input))
  const cstk = cookies.get(CSTK_NAME) ?? ''
  if (!cstk) {
    const hint = cookies.size
      ? `这串里只有 ${[...cookies.keys()].join(' / ')}，缺 ${CSTK_NAME}。`
      : '没从这串里认出任何 cookie（需要 k=v; k=v 或 JSON 形式）。'
    throw new CookieError(`youdao: 缺 ${CSTK_NAME}，这串 cookie 用不了。${hint}取法：${HOW_TO_GET_COOKIE}`)
  }
  return {
    cookies: Object.fromEntries(cookies),
    cookie: formatCookieHeader(cookies),
    cstk,
    login: loginOfCookies(cookies),
    names: [...cookies.keys()],
  }
}

/**
 * Render the canonical `k=v; k=v` header the requests use.
 * @param {Map<string, string> | Record<string, string>} cookies
 */
export function formatCookieHeader(cookies) {
  const entries = cookies instanceof Map ? [...cookies] : Object.entries(cookies ?? {})
  return entries.map(([name, value]) => `${name}=${value}`).join('; ')
}

/** Login name as it appears in `YNOTE_LOGIN` (percent-decoded). */
function loginOfCookies(cookies) {
  return decodeCookieValue(cookies.get('YNOTE_LOGIN') ?? '')
}

/**
 * Login name of a stored cookie header, or `''` when the header is unusable.
 * Status tools use this; it is the only cookie-derived value that may be shown.
 * @param {unknown} cookieHeader
 */
export function loginOf(cookieHeader) {
  try {
    return parseCookieInput(cookieHeader).login
  } catch {
    return ''
  }
}

/**
 * The `cstk` value inside a stored header. `''` when absent - callers treat that
 * as "not configured" rather than sending a request without it.
 * @param {unknown} cookieHeader
 */
export function cstkOf(cookieHeader) {
  try {
    return parseCookieInput(cookieHeader).cstk
  } catch {
    return ''
  }
}
