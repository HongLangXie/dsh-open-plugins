/**
 * Small helpers shared by the read tools and the write tools.
 *
 * Two rules live here so they cannot drift between files:
 *
 *   1. **annotate, never unite** - `nullable()` produces a schema field with a
 *      description and **no `type`**. The host refuses a schema whose `type` is
 *      an array of types (the union form, e.g. string-or-null), and a refused
 *      schema means *zero* tools registered, not one broken tool (plugin spec,
 *      "output.schema 不许写联合类型"). Description-only fields sidestep the
 *      whole class of failure.
 *   2. **two gates** - a write refuses while `readOnly` is on, and refuses again
 *      without `confirm: true`. Both run before any request is built, so a
 *      refused write cannot have touched the network.
 */
import { YuqueError } from './http.js'
import { redact } from './redact.js'

/**
 * A schema field that may be `null`: description only, deliberately no `type`.
 * @param {string} description
 */
export function nullable(description) {
  return { description }
}

/** Trimmed string; `undefined`/`null` become '' so a form field is never undefined. */
export function text(value) {
  return typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value)
}

/**
 * Wrap any failure into one redacted, actionable error.
 * @param {unknown} error
 * @param {string} what human label for the action that failed
 * @returns {Error}
 */
export function fail(error, what) {
  if (error instanceof YuqueError) {
    const hint = error.hint ? `（${error.hint}）` : ''
    const at = error.url ? ` [${error.url}]` : ''
    return new Error(`${error.message}${hint}${at}`)
  }
  return new Error(`yuque: ${what}出错：${redact(error?.message ?? error)}`)
}

/**
 * Gate 1: read-only mode. The message names the exact switch to flip.
 * @param {{ readOnly?: boolean }} settings
 * @param {string} action human name of the write action
 */
export function assertNotReadOnly(settings, action) {
  if (settings?.readOnly !== false) {
    throw new Error(
      `yuque: 当前是只读模式（readOnly=true），拒绝${action}。`
      + '要真的写，请用 yuque_configure 传 readOnly: false 与 confirm: true（或改插件 config 的 readOnly）。',
    )
  }
}

/**
 * Gate 2: the explicit confirmation. Same rule as this repo's residue "清空"
 * and sentinel_clear - a write never happens on a guess about intent.
 */
export function assertConfirmed(args, action) {
  if (args?.confirm !== true) {
    throw new Error(`yuque: ${action}会改动语雀上的数据，必须显式确认：请再调用一次并带上 confirm: true。`)
  }
}

/** Both gates, in order, before anything else happens. */
export function assertWriteAllowed(settings, args, action) {
  assertNotReadOnly(settings, action)
  assertConfirmed(args, action)
}
