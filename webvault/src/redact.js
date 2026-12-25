/**
 * Redaction helpers for the webvault plugin.
 *
 * The passwords this plugin holds live in the host credentials service, never in
 * our settings file - but a tool can still leak one by accident: an error message
 * that quotes the failing input, a log line built from `JSON.stringify(args)`, a
 * recipe step that embedded the literal value. Every string that leaves this
 * plugin goes through one of these two functions first.
 *
 * Two levels, because "knowing the pattern" and "knowing the value" are
 * different problems:
 *
 *   - `redact()` masks anything that *looks* like a credential. It is the only
 *     thing that can be applied to text we did not build (host error messages,
 *     a URL a user pasted).
 *   - `redactWith()` also masks the exact stored values. A password is not
 *     required to look like one ("1234"), so pattern matching alone is not
 *     enough once we hold the real value.
 */

/** What a masked value looks like in every message this plugin produces. */
export const MASK = '****'

/** Longest error text we ever hand to a caller. */
export const MESSAGE_LIMIT = 400

/**
 * Shortest secret worth substituting by value. Below this, masking would eat
 * ordinary words ("密码是 ab" -> "密码是 ****" is fine, but "ab" occurring inside
 * "absolutely" is not), so error messages must simply never carry the password.
 */
export const MIN_VALUE_LENGTH = 3

/**
 * The invariant table. Order matters: the JSON-shaped rule runs first so a
 * quoted value is replaced as a whole instead of being cut at the first quote.
 */
const RULES = [
  // `"password": "hunter2"` / `'token': 'abc'` - the shape of any JSON or YAML
  // body that ends up inside an error message.
  {
    pattern: /("(?:password|passwd|pwd|secret|token)"\s*:\s*)"[^"]*"/gi,
    replace: `$1"${MASK}"`,
  },
  {
    pattern: /(?:password|passwd|pwd|secret|token|密码|口令)\s*[:=：]\s*(?:"[^"]*"|'[^']*'|[^\s,;，；)}\]"']+)/gi,
    replace: (matched) => matched.replace(/([:=：]\s*)(?:"[^"]*"|'[^']*'|[^\s,;，；)}\]"']+)\s*$/, `$1${MASK}`),
  },
]

/**
 * Mask credentials in an arbitrary string.
 * @param {unknown} value
 * @param {number} [limit] truncation limit (`MESSAGE_LIMIT` by default)
 * @returns {string}
 */
export function redact(value, limit = MESSAGE_LIMIT) {
  return truncate(maskPatterns(asText(value)), limit)
}

/**
 * Redact, and additionally replace every occurrence of the given secret values.
 * Used wherever the plugin holds a password and is about to build text around it.
 * @param {unknown} value
 * @param {string|string[]} secrets
 * @param {number} [limit]
 * @returns {string}
 */
export function redactWith(value, secrets, limit = MESSAGE_LIMIT) {
  let text = maskPatterns(asText(value))
  const list = (Array.isArray(secrets) ? secrets : [secrets])
    .filter((item) => typeof item === 'string' && item.length >= MIN_VALUE_LENGTH)
    // Longest first: masking a shorter secret that is a substring of a longer one
    // would leave the tail of the longer one behind.
    .sort((a, b) => b.length - a.length)
  for (const secret of list) text = text.split(secret).join(MASK)
  return truncate(text, limit)
}

/**
 * Truncate with an explicit marker, so a truncated value is never mistaken for
 * the whole thing.
 * @param {unknown} value
 * @param {number} limit
 */
export function truncate(value, limit = MESSAGE_LIMIT) {
  const text = asText(value)
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…(+${text.length - limit} 字符已截断)`
}

function asText(value) {
  if (typeof value === 'string') return value
  return value === undefined || value === null ? '' : String(value)
}

function maskPatterns(text) {
  let out = text
  for (const rule of RULES) out = out.replace(rule.pattern, rule.replace)
  return out
}
