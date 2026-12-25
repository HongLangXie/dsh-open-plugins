/**
 * Redaction helpers. Every string that can leave this plugin (tool output, error
 * message, log line) goes through `redact()` first.
 *
 * Why a module of its own: the PAT lives only in the DSH credentials service,
 * but one careless `${JSON.stringify(args)}`, one fetch error that quotes the
 * request, or one echoed response body would put it into a session log. A single
 * chokepoint is cheaper to audit than a rule that says "remember to mask it".
 */

/** Longest response body excerpt we ever put into an error message. */
export const BODY_EXCERPT_LIMIT = 200

/** Longest error text we ever hand to a caller. */
export const MESSAGE_LIMIT = 400

/**
 * The invariant table: what may appear, and what replaces it.
 * Order matters - whole-header rules run before the bare-token ones.
 */
const RULES = [
  // A whole Authorization header, scheme and value included: one rule so the
  // bearer blob can never be left behind as a stray "word".
  { pattern: /\b(authorization|proxy-authorization)\b\s*[:=]\s*["']?(?:Basic|Bearer|token)?\s*[^\s"',;)]+/gi, replace: '$1: ****' },
  // Bare scheme + value, e.g. inside a fetch error message. The value must look
  // like a credential (8+ credential-ish chars), so ordinary prose such as
  // "Bearer 令牌" is left alone instead of becoming "Bearer ****".
  { pattern: /\b(Basic|Bearer|token)\s+[A-Za-z0-9+/=._~-]{8,}/gi, replace: '$1 ****' },
  // Anything that looks like a credential inside a JSON error body.
  { pattern: /("(?:password|passwd|pwd|token|secret|apiKey|api_key|pat|access_token|accessToken)"\s*:\s*")[^"]*(")/gi, replace: '$1****$2' },
  // GitHub's own token prefixes: classic PAT / OAuth / app / server / refresh,
  // and the fine-grained shape (`github_pat_...`).
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, replace: '****' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, replace: '****' },
  // Token-ish query parameters (they should never exist here, but if they do).
  { pattern: /([?&](?:access_token|token|client_secret|pat)=)[^&\s]*/gi, replace: '$1****' },
]

/**
 * Mask credentials in an arbitrary string.
 * @param {unknown} value
 * @param {number} [limit] truncation limit (`MESSAGE_LIMIT` by default)
 * @returns {string}
 */
export function redact(value, limit = MESSAGE_LIMIT) {
  let text = typeof value === 'string' ? value : String(value ?? '')
  for (const rule of RULES) text = text.replace(rule.pattern, rule.replace)
  return truncate(text, limit)
}

/**
 * Truncate with an explicit marker, so a truncated value is never mistaken for
 * the whole thing.
 * @param {unknown} value
 * @param {number} limit
 */
export function truncate(value, limit = BODY_EXCERPT_LIMIT) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…(+${text.length - limit} 字符已截断)`
}

/**
 * Redact a URL while keeping it diagnosable: the path and query **names**
 * survive, the userinfo part and the values of token-ish parameters do not.
 * @param {unknown} value
 */
export function redactUrl(value) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return redact(text, 300)
    .replace(/\/\/[^/@\s]*@/g, '//****@')
    .replace(/([?&](?:access_token|token|pat)=)[^&\s]*/gi, '$1****')
}

/**
 * The belt-and-braces layer: replace the **exact** secrets this call holds.
 *
 * Pattern rules can miss an exotic token, but a literal substring match cannot:
 * whatever the token is, it is gone. Used by the HTTP layer on every error path
 * (that is where an implementation detail is most likely to be quoted back).
 *
 * @param {unknown} value
 * @param {string[]} secrets values to remove; short ones are ignored
 * @param {number} [limit]
 * @returns {string}
 */
export function maskExact(value, secrets, limit = MESSAGE_LIMIT) {
  let text = typeof value === 'string' ? value : String(value ?? '')
  for (const secret of Array.isArray(secrets) ? secrets : []) {
    const needle = typeof secret === 'string' ? secret.trim() : ''
    // Short strings would mask ordinary words ("work", "main"); a credential is
    // never that short.
    if (needle.length < 8) continue
    text = text.split(needle).join('****')
  }
  return redact(text, limit)
}
