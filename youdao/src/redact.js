/**
 * Redaction: the single exit every string from this plugin passes through.
 *
 * A Youdao session cookie *is* the account: whoever holds `YNOTE_CSTK` can read
 * and rewrite every note, and the value also travels as the `cstk` query
 * parameter on every request. So it never leaves the request builder, and any
 * message that could quote it (fetch errors quote the URL, HTTP error bodies
 * echo parameters) is masked before it can reach a session log.
 */

/** Longest message we ever hand to a caller. */
export const MESSAGE_LIMIT = 400

/** Longest response-body excerpt we ever put into an error message. */
export const BODY_EXCERPT_LIMIT = 200

/** Cookie names Youdao uses for the web session (the first one is mandatory). */
const COOKIE_NAMES = [
  'YNOTE_CSTK', 'YNOTE_LOGIN', 'YNOTE_SESS', 'YNOTE_PERS',
  'YNOTE_SESSID', 'YNOTE_TOKEN', 'YNOTE_USER', 'YNOTE_APPKEY',
].join('|')

/**
 * What a cookie / cstk value may consist of. Deliberately **narrow**: URL-safe
 * characters only. A `[^\s]*` style pattern looks simpler but eats the text that
 * follows the value ("cstk=abc]（原文已备份到 …" lost the bracket and the
 * Chinese), and this file must mask values without mangling the sentence.
 */
const VALUE_CHARS = '[A-Za-z0-9%_.~+\\/=-]+'

/**
 * The invariant table: what may appear, and what replaces it.
 * Order matters - the whole-header rule runs before the per-name one so a
 * pasted `Cookie: ...` line can never be half-masked.
 */
const RULES = [
  // A whole Cookie header, scheme and value included.
  { pattern: /\b(cookie)\b\s*[:=]\s*[^\n\r]+/gi, replace: '$1: ****' },
  // Individual Youdao cookie pairs, anywhere in a string.
  { pattern: new RegExp(`\\b(${COOKIE_NAMES})\\s*=\\s*${VALUE_CHARS}`, 'gi'), replace: '$1=****' },
  // The cstk query parameter: the very same secret in URL form.
  { pattern: new RegExp(`([?&]cstk=)${VALUE_CHARS}`, 'gi'), replace: '$1****' },
  // Token-ish JSON fields an error body might carry.
  { pattern: /("(?:cstk|cookie|YNOTE_CSTK|YNOTE_SESS|YNOTE_LOGIN)"\s*:\s*")[^"]*(")/gi, replace: '$1****$2' },
]

/**
 * Split a stored cookie header into the literal strings that must never leak:
 * the whole header, plus each individual value. Longest first, so masking the
 * whole header does not leave a value behind as a stray "word".
 * @param {unknown} secret
 * @returns {string[]}
 */
export function sensitiveTokens(secret) {
  const text = typeof secret === 'string' ? secret.trim() : ''
  if (!text) return []
  const tokens = [text]
  for (const part of text.split(/[;\n\r]+/)) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const value = part.slice(index + 1).trim()
    // Short values would mask ordinary words (`1`, `ok`); every real cookie
    // value is longer than this.
    if (value.length >= 8) tokens.push(value)
  }
  return [...new Set(tokens)].sort((a, b) => b.length - a.length)
}

/**
 * Mask credentials in an arbitrary string.
 * @param {unknown} value
 * @param {{ secret?: string, limit?: number }} [options]
 * @returns {string}
 */
export function redact(value, options = {}) {
  const { secret = '', limit = MESSAGE_LIMIT } = options ?? {}
  let text = typeof value === 'string' ? value : String(value ?? '')
  for (const token of sensitiveTokens(secret)) text = text.split(token).join('****')
  for (const rule of RULES) text = text.replace(rule.pattern, rule.replace)
  return truncate(text, limit)
}

/**
 * Redact a URL while keeping it diagnosable: path and query *names* survive,
 * the userinfo part and token-ish values do not.
 * @param {unknown} value
 * @param {{ secret?: string }} [options]
 */
export function redactUrl(value, options = {}) {
  return redact(value, { ...options, limit: 300 })
    .replace(/\/\/[^/@\s]*@/g, '//****@')
    .replace(/([?&](?:password|token|pat|cstk|key)=)[^&\s]*/gi, '$1****')
}

/**
 * Truncate with an explicit marker, so a truncated value is never mistaken for
 * the whole thing.
 * @param {unknown} value
 * @param {number} [limit]
 */
export function truncate(value, limit = BODY_EXCERPT_LIMIT) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…(+${text.length - limit} 字符已截断)`
}
