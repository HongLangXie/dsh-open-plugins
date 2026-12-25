/**
 * Shared plumbing for the nine tools: settings, the cookie, one client, and the
 * two write gates.
 *
 * Gate discipline ("两道门", docs/设计/youdao.md):
 *   1. `readOnly` - true by default. Every write tool refuses while it is on.
 *   2. `confirm: true` - must be passed explicitly on every write call.
 * Both checks run **before** the client is built, so a refused write cannot have
 * touched the network (pinned by a call-counting fake fetch in the suite).
 */
import { createClient, createThrottle, YoudaoError } from './client.js'
import { CookieError } from './cookie.js'
import { redact } from './redact.js'
import {
  DEFAULT_REQUEST_INTERVAL_MS,
  loadSettings,
  readCookie,
  resolveDshHome,
} from './settings.js'

/** Bounded default for every request this plugin makes. */
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000

/** How many entries one `youdao_list` may return. */
export const DEFAULT_LIST_LIMIT = 100
export const MAX_LIST_LIMIT = 500

/** A folder scan is bounded by requests as well as by entries. */
export const MAX_SCAN_REQUESTS = 120
export const MAX_SCAN_DEPTH = 6

const text = (value) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value))
export { text as textOf }

/**
 * Wrap any failure into one redacted, actionable error.
 *
 * `secret` is the stored cookie header. Passing it here is what makes the
 * invariant "no error message ever contains a cookie value" hold even when the
 * message came from somewhere careless (a fetch error quotes the URL).
 * @param {unknown} error
 * @param {string} what short human label
 * @param {string} [secret]
 */
export function fail(error, what, secret = '') {
  if (error instanceof YoudaoError || error instanceof CookieError) {
    const hint = error instanceof YoudaoError && error.hint ? `（${error.hint}）` : ''
    const at = error instanceof YoudaoError && error.url ? ` [${error.url}]` : ''
    return new Error(`${error.message}${hint}${at}`)
  }
  const message = redact(error?.message ?? error, { secret })
  // Messages built by the gates are already complete sentences; prefixing them
  // again would read as "改设置出错：youdao: ...".
  if (message.startsWith('youdao: ')) return new Error(message)
  return new Error(`youdao: ${what}出错：${message}`)
}

/**
 * Gate 1: read-only mode. The message names the exact switch to flip.
 * @param {{ readOnly?: boolean }} settings
 * @param {string} action human name of the write action
 */
export function assertNotReadOnly(settings, action) {
  if (settings?.readOnly !== false) {
    throw new Error(
      `youdao: 当前是只读模式（readOnly=true），拒绝${action}。`
      + '要真的写，先调用 youdao_configure 并传 readOnly: false（需要 confirm: true）。'
      + '提醒：写的是线上笔记，改了没有撤销。',
    )
  }
}

/**
 * Gate 2: the explicit confirmation. Same rule as this repo's residual-cleanup
 * and sentinel_clear - a write never happens on a guess about intent.
 * @param {{ confirm?: boolean }} args
 * @param {string} action
 */
export function assertConfirmed(args, action) {
  if (args?.confirm !== true) {
    throw new Error(`youdao: ${action}会改动有道云上的数据，必须显式确认：请再调用一次并带上 confirm: true。`)
  }
}

/** Both gates, in order, before anything else happens. */
export function assertWriteAllowed(settings, args, action) {
  assertNotReadOnly(settings, action)
  assertConfirmed(args, action)
}

/**
 * Build the per-plugin runtime: one throttle (so the >=300ms gap spans tool
 * calls, not just one), a diagnostics sink, and the two accessors the tools use.
 *
 * @param {object} ctx cordis host context
 * @param {{ config?: object, dshHome?: string, fetchImpl?: typeof fetch, now?: () => number, sleep?: (ms: number) => Promise<unknown> }} [options]
 */
export function createRuntime(ctx, options = {}) {
  const config = options.config && typeof options.config === 'object' ? options.config : {}
  const dshHome = options.dshHome ?? resolveDshHome()
  const state = { lastError: null, lastOkAt: null, requestIntervalMs: null }
  const throttle = createThrottle({
    intervalOf: () => state.requestIntervalMs ?? DEFAULT_REQUEST_INTERVAL_MS,
    now: options.now,
    sleep: options.sleep,
  })

  /** Settings only: no credential, no socket. */
  function settings() {
    return loadSettings(dshHome, config)
  }

  /** The cookie as the host stores it (`{ configured, login, ... }`). */
  function cookie() {
    return readCookie(ctx)
  }

  /**
   * Everything a tool needs to make a call. Throws a readable error when the
   * plugin is not configured yet - never sends a request without `cstk`.
   */
  async function connect() {
    const merged = await settings()
    state.requestIntervalMs = merged.requestIntervalMs
    const info = await readCookie(ctx)
    if (info.unavailable) {
      throw new Error('youdao: 宿主的 credentials 服务不可用，读不到也没法保存 cookie')
    }
    if (!info.configured) {
      throw new Error('youdao: 还没贴 cookie。先用 youdao_auth_set 贴一次（浏览器 F12 → Application → Cookies → note.youdao.com）')
    }
    const client = createClient({
      secret: info.cookie,
      settings: merged,
      fetchImpl: options.fetchImpl,
      throttle,
      state,
      now: options.now,
    })
    return { settings: merged, client, secret: info.cookie, login: info.login }
  }

  // `fetchImpl` is exposed for the browser-control bridge tools: they talk to
  // loopback HTTP instead of Youdao, and the suite injects the same fake.
  return { ctx, dshHome, config, state, settings, cookie, connect, throttle, fetchImpl: options.fetchImpl }
}
