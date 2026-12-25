/**
 * Shared plumbing for the tool modules: the per-call runtime, the two gates, and
 * the few formatters every renderer needs.
 *
 * Why its own module: `tools.js` orchestrates, `query-tools.js` and
 * `write-tools.js` own the definitions, and all three need exactly the same
 * `runtime()` / `fail()` / gate behaviour. Keeping one copy means a gate can
 * never be "slightly different" in one half.
 */
import { createApi } from './api.js'
import { GitHubError, githubRequest } from './http.js'
import { redact } from './redact.js'
import {
  checkConfigured, mergeConfig, readSecret, readSettingsFile, resolveAccount, resolveDshHome,
  DEFAULT_TIMEOUT_MS,
} from './settings.js'

/** Bounded default for every request this plugin makes. */
export const DEFAULT_TOOL_TIMEOUT_MS = DEFAULT_TIMEOUT_MS

export const ACCOUNT_PARAM = {
  type: 'string',
  description: '账户别名（如 work / personal）；不填就用默认账户',
}

export const TIMEOUT_PARAM = {
  type: 'number',
  description: `可选超时上限（毫秒），默认 ${DEFAULT_TOOL_TIMEOUT_MS}`,
}

/** Anything a tool argument can be, as a string (`null`/`undefined` -> ''). */
export const text = (value) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value))

/** Label list from the model: strings only, trimmed, deduplicated. */
export const labelsOf = (value) => {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  const out = []
  for (const item of raw) {
    const label = text(item).trim()
    if (label && !out.includes(label)) out.push(label)
  }
  return out
}

/** Wrap any failure into one redacted, actionable error. */
export function fail(error, what) {
  if (error instanceof GitHubError) {
    const hint = error.hint ? `（${error.hint}）` : ''
    const at = error.url ? ` [${error.url}]` : ''
    return new Error(`${error.message}${hint}${at}`)
  }
  return new Error(`github: ${what}出错：${redact(error?.message ?? error)}`)
}

/**
 * Resolve everything one call needs: merged settings + the picked account + its
 * PAT. The secret stays inside this object; nothing below returns it.
 */
export async function createRuntime(ctx, config, args, fetchImpl) {
  const dshHome = resolveDshHome()
  const settings = mergeConfig(await readSettingsFile(dshHome), config)
  const picked = resolveAccount(settings, args?.account)
  if (!picked.ok) throw new Error(`github: ${picked.message}`)
  const account = picked.account
  const record = await readSecret(ctx, account.alias)
  const readiness = checkConfigured(account, record)
  const request = (options) => githubRequest({
    apiBase: account.apiBase,
    token: record.secret,
    fetchImpl,
    ...options,
    timeoutMs: options.timeoutMs ?? settings.timeoutMs,
  })
  return { settings, account, readiness, api: createApi({ request }) }
}

/** Refuse to call GitHub while the account still has no usable configuration. */
export function requireReady(readiness, what) {
  if (!readiness.ok) throw new Error(`github: ${readiness.message}（配置好之后再试${what}）`)
}

/**
 * Gate 1: read-only mode. The message names the exact switch to flip.
 * @param {{ readOnly?: boolean }} settings
 * @param {string} action human name of the write action
 */
export function assertNotReadOnly(settings, action) {
  if (settings?.readOnly !== false) {
    throw new Error(
      `github: 当前是只读模式（readOnly=true），拒绝${action}。`
      + '要真的写，请先调用 github_configure 并带上 { readOnly: false, confirm: true }'
      + '（或把插件 config 的 readOnly 设为 false）。',
    )
  }
}

/**
 * Gate 2: the explicit confirmation. Same rule as this repo's residue "清空"
 * and sentinel_clear - a write never happens on a guess about intent.
 */
export function assertConfirmed(args, action) {
  if (args?.confirm !== true) {
    throw new Error(`github: ${action}，必须显式确认：请再调用一次并带上 confirm: true。`)
  }
}

/** Both gates, in the order the error message should report them. */
export function assertWriteAllowed(settings, args, action) {
  assertNotReadOnly(settings, action)
  assertConfirmed(args, action)
}

/**
 * A field that may be `null`.
 *
 * The host enforces a narrow JSON-Schema subset when a tool is registered:
 * `ctx.tools.register()` runs `assertSupportedJsonSchema(output.schema)`, and a
 * **type array** (`type: ['string', 'null']`) is rejected with
 * `… .type must be a single type string (type arrays are not supported)`.
 * That throw happens inside `apply()`, so a single union type hides **every**
 * tool of the plugin - which is exactly how this plugin shipped zero tools.
 * A nullable leaf is therefore an annotation-only schema: legal JSON Schema,
 * no type constraint, so `null` passes; the description keeps the intended
 * type visible to the model.
 * @param {'string'|'number'|'boolean'} type
 */
export const nullable = (type) => ({ description: `${type}｜读不到时为 null` })

/** The quota triple every tool reports alongside its answer. */
export const rateSchema = {
  type: 'object',
  properties: {
    limit: nullable('number'),
    remaining: nullable('number'),
    resetAt: nullable('string'),
  },
}

/** One line a human can read: "额度 42/5000（重置 …）". */
export const rateLine = (rate) => (rate?.remaining === null || rate?.remaining === undefined
  ? '额度未知'
  : `额度 ${rate.remaining}/${rate.limit ?? '?'}（重置 ${rate.resetAt ?? '未知'}）`)
