/**
 * Redaction helpers. Every string that can leave this plugin (tool output, panel
 * output, error message, log line) goes through `redact()` first.
 *
 * Why a module of its own: the token lives only in the DSH credentials service,
 * but with Yuque the credential travels in a **custom request header**
 * (`X-Auth-Token`). One careless `${JSON.stringify(args)}`, one fetch error that
 * quotes the request, or one echoed response body would put it into a session
 * log. One chokepoint is cheaper to audit than a rule that says "remember to
 * mask it here".
 */

/** Longest response body excerpt we ever put into an error message. */
export const BODY_EXCERPT_LIMIT = 200

/** Longest error text we ever hand to a caller. */
export const MESSAGE_LIMIT = 400

/**
 * The invariant table: what may appear, and what replaces it.
 * Order matters - the header rules run before the bare-value ones.
 */
const RULES = [
  // A whole auth header, name and value included. `X-Auth-Token` is Yuque's.
  { pattern: /\b(x-auth-token|authorization|proxy-authorization)\b\s*[:=]\s*["']?[^\s"',;)]+/gi, replace: '$1: ****' },
  // Anything that looks like a credential inside a JSON error body.
  { pattern: /("(?:token|access_token|accessToken|apiKey|api_key|secret|password|pat)"\s*:\s*")[^"]*(")/gi, replace: '$1****$2' },
  // Token-ish query parameters (they should never exist here, but if they do).
  { pattern: /([?&](?:token|access_token|api_key|pat)=)[^&\s]*/gi, replace: '$1****' },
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
    .replace(/([?&](?:token|access_token|api_key|pat)=)[^&\s]*/gi, '$1****')
}

/**
 * The belt-and-braces layer: replace the **exact** secret this call holds.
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
    // Short strings would mask ordinary words; a credential is never that short.
    if (needle.length < 8) continue
    text = text.split(needle).join('****')
  }
  return redact(text, limit)
}
