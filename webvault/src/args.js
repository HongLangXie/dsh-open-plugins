/**
 * Small helpers shared by the two tool modules (`tools.js` and
 * `recipe-tools.js`).
 *
 * They live in their own module so the two registration modules never import
 * each other: a cross-import between tool files is a cycle waiting to explode
 * during module evaluation.
 */
import { redact, redactWith } from './redact.js'

/** Coerce anything a model may send into a trimmed string. */
export function textOf(value) {
  if (typeof value === 'string') return value.trim()
  return value === undefined || value === null ? '' : String(value).trim()
}

/**
 * Wrap any failure into one redacted, actionable error. Plugin spec 6: a failed
 * tool throws, it never returns `null` dressed up as success.
 *
 * An error this plugin produced itself already says what happened, so it is
 * passed through (keeping its `code`); only foreign errors get the context
 * prefix. Either way the text goes through `redactWith`, because the input that
 * caused the failure may carry the password.
 * @param {unknown} error
 * @param {string} what what the tool was doing, in Chinese
 * @param {string[]} [secrets] values to mask by content, when known
 */
export function fail(error, what, secrets = []) {
  const message = redactWith(error?.message ?? error, secrets.filter(Boolean))
  if (message.startsWith('webvault: ')) {
    const wrapped = new Error(message)
    if (error?.code) wrapped.code = error.code
    return wrapped
  }
  return new Error(`webvault: ${what}出错：${message}`)
}

/**
 * Every mutating tool needs this. Same rule as this repo's residue "清空" and
 * sentinel_clear: a write never happens on a guess about intent.
 * @param {object} args
 * @param {string} action what the write does, in Chinese
 */
export function assertConfirmed(args, action) {
  if (args?.confirm !== true) {
    throw new Error(
      `webvault: ${action}会改动本地存下来的站点/配方，必须显式确认：请再调用一次并带上 confirm: true。`,
    )
  }
}

/** The `[{ type: 'text', text }]` block array every `render()` returns. */
export function blocks(lines) {
  const list = Array.isArray(lines) ? lines.filter((line) => typeof line === 'string') : [String(lines ?? '')]
  return [{ type: 'text', text: list.join('\n') }]
}

/**
 * A long value that has to appear in a one-line message (a step, an expect).
 * @param {string} value
 * @param {number} [limit]
 */
export function clip(value, limit = 160) {
  const text = typeof value === 'string' ? value : ''
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/** Re-exported so the tool modules have a single place to pull redaction from. */
export { redact }
