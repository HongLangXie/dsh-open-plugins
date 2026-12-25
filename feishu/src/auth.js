/**
 * Feishu (Lark) user-identity OAuth - v2 endpoints only.
 *
 * Measured facts this module encodes; do not "simplify" them back:
 *
 *   1. Authorisation goes through the **v2 authorize endpoint on
 *      `accounts.feishu.cn`**. The v1 page (`/open-apis/authen/v1/index`) silently
 *      issues a token carrying only `auth:user.id:read`, and every drive/docx call
 *      then fails. That trap cost four round trips; `buildAuthorizeUrl()` exists so
 *      nobody hand-writes the URL again.
 *   2. Code exchange and refresh both POST JSON to
 *      `open.feishu.cn/open-apis/authen/v2/oauth/token`.
 *   3. Every successful refresh **rotates** the refresh token - the old one dies
 *      immediately. The new value must be written back atomically inside the same
 *      operation; keeping the old value in memory and "using it once more" makes the
 *      next refresh answer `code 20064` and forces a fresh authorisation.
 *   4. Tokens never appear in an error message, in a log line or in the `raw`
 *      summary a caller may print. Lengths are fine. `scrubText()` is the net that
 *      catches whatever the server echoes back inside `msg`.
 *
 * Caller contract (who supplies the app secret):
 *   - `appId` comes from `<DSH_HOME>/feishu/settings.json`; `getAccessToken()` reads
 *     it itself.
 *   - `appSecret` is **passed in on every call** by the plugin's tool layer, which
 *     reads it from the host `credentials` service under `APP_SECRET_CREDENTIAL_KEY`
 *     (`{ kind: 'api-key', key: <secret> }`). This module never reads it off disk, so
 *     no code path here can leak it into a file, a log or a return value.
 *   - `fetchImpl` and `now` are injectable, so the whole file is testable offline.
 */
import { readFile } from 'node:fs/promises'

import {
  APP_SECRET_CREDENTIAL_KEY, DEFAULT_SCOPES, normalizeScopes, readSettings, sessionPath,
  writeJsonAtomic,
} from './settings.js'

// Re-exported so a caller asking this module "which scopes does the authorise URL
// carry by default?" gets the same list `buildAuthorizeUrl()` uses, instead of
// importing it from a second module and risking the two drifting apart.
export { APP_SECRET_CREDENTIAL_KEY, DEFAULT_SCOPES }

/** v2 authorize page: the only one that yields real user scopes. */
export const AUTHORIZE_ENDPOINT = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize'

/** v2 token endpoint, shared by code exchange and refresh. */
export const TOKEN_ENDPOINT = 'https://open.feishu.cn/open-apis/authen/v2/oauth/token'

/** Loopback callback the local listener answers on. */
export const CALLBACK_HOST = '127.0.0.1'
export const CALLBACK_PATH = '/feishu/callback'

/**
 * Treat a token as expired this long before it really is, so a request that starts
 * just before expiry cannot arrive just after it.
 */
export const REFRESH_MARGIN_MS = 120_000

export const DEFAULT_TIMEOUT_MS = 30_000

/** Told to the caller on every rotation - see fact 3 above. */
export const PERSIST_REFRESH_TOKEN_NOTE =
  '刷新会换发新的 refresh_token，旧的立刻失效：请在同一步里用 writeSession() 原子写回，'
  + '写失败必须抛错，不要继续用旧值（否则下次刷新会 400 code 20064）'

/** A string field that must be present and non-empty. */
function requireText(value, name) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw new Error(`飞书：${name} 不能为空`)
  return text
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback
}

/** An error carrying a machine-readable `code`, e.g. `oauth-20029`. */
function oauthError(code, message, extra = {}) {
  const error = new Error(message)
  error.code = code
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) error[key] = value
  }
  return error
}

/**
 * Remove every occurrence of the given secrets from a string. Short values are
 * skipped: scrubbing a 3-character secret would shred unrelated text. This is the
 * last line of defence for anything the server or the network echoes back.
 * @param {unknown} text
 * @param {Array<string | undefined | null>} [secrets]
 */
export function scrubText(text, secrets = []) {
  let out = String(text ?? '')
  for (const candidate of secrets) {
    const secret = typeof candidate === 'string' ? candidate : ''
    if (secret.length < 6) continue
    out = out.split(secret).join('***')
  }
  return out
}

/** Value-bearing secret fields: `access_token`, `refresh_token`, `client_secret`. */
function isSecretField(key, value) {
  if (typeof value !== 'string') return false
  if (/(secret|password)/i.test(key)) return true
  return /token$/i.test(key)
}

/**
 * A copy of a server payload safe to return, print or log: every token/secret value
 * is replaced by its length.
 *
 * Note the narrowness on purpose: `token_type: 'Bearer'` and the numeric
 * `refresh_token_expires_in` are diagnostics, not secrets, so they survive.
 * @param {unknown} value
 */
export function redactPayload(value) {
  if (Array.isArray(value)) return value.map((item) => redactPayload(item))
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSecretField(key, item) ? `[已隐去 ${item.length} 字符]` : redactPayload(item)
  }
  return out
}

/**
 * Build the v2 authorize URL.
 *
 * Encoded with `encodeURIComponent`, not `URLSearchParams`: the latter writes spaces
 * as `+`, and the scope list is space separated, so `%20` keeps the query readable
 * and unambiguous. The app secret is never part of this URL and cannot be - the
 * parameter set below is closed.
 * @param {{ appId?: string, redirectUri?: string, state?: string, scopes?: string[] | string }} [options]
 */
export function buildAuthorizeUrl(options = {}) {
  const { appId, redirectUri: redirect, state = '', scopes = DEFAULT_SCOPES } = options
  const pairs = [
    ['client_id', requireText(appId, 'appId')],
    ['redirect_uri', requireText(redirect, 'redirectUri')],
    ['response_type', 'code'],
    ['state', asString(state)],
    ['scope', normalizeScopes(scopes).join(' ')],
    // `state` is the one pair that always survives: a caller that passes nothing gets
    // an explicit empty `state=`, not a URL the server cannot tell apart from one that
    // never had the parameter. Every other empty value is still dropped.
  ].filter(([key, value]) => key === 'state' || value !== '')
  const query = pairs
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join('&')
  return `${AUTHORIZE_ENDPOINT}?${query}`
}

/** The loopback callback URI for a given local port. */
export function redirectUri(port) {
  const value = Number(port)
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`飞书：redirectPort 不合法（${port}），应为 1-65535 的整数`)
  }
  return `http://${CALLBACK_HOST}:${value}${CALLBACK_PATH}`
}

/** Use the injected fetch when there is one, else the runtime's global fetch. */
function resolveFetch(fetchImpl) {
  if (typeof fetchImpl === 'function') return fetchImpl
  if (typeof globalThis.fetch === 'function') return globalThis.fetch.bind(globalThis)
  throw new Error('飞书：没有可用的 fetch（请注入 fetchImpl）')
}

/** POST one JSON body to the v2 token endpoint and return the parsed payload. */
async function requestToken({ body, fetchImpl, timeoutMs, secrets }) {
  const doFetch = resolveFetch(fetchImpl)
  const init = {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    init.signal = AbortSignal.timeout(timeoutMs)
  }
  let response
  try {
    response = await doFetch(TOKEN_ENDPOINT, init)
  } catch (error) {
    const reason = scrubText(error?.message ?? String(error), secrets)
    throw oauthError('oauth-network', `飞书令牌接口连不上：${reason}`)
  }
  const status = Number(response?.status ?? 0)
  let payload = null
  if (typeof response?.json === 'function') {
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
  }
  const bodyCode = payload && typeof payload === 'object' && payload.code !== undefined
    ? payload.code
    : null
  const httpOk = status >= 200 && status < 300
  const codeOk = bodyCode === null || Number(bodyCode) === 0
  if (!httpOk || !codeOk) {
    const code = bodyCode !== null ? `oauth-${bodyCode}` : `oauth-http-${status || 'unknown'}`
    const msg = payload && typeof payload.msg === 'string'
      ? scrubText(payload.msg, secrets).slice(0, 200)
      : ''
    throw oauthError(code, `飞书令牌接口返回失败：code=${bodyCode ?? 'unknown'}，`
      + `HTTP ${status || 'unknown'}${msg ? `，${msg}` : ''}`, { upstreamCode: bodyCode })
  }
  return payload && typeof payload === 'object' ? payload : {}
}

/** The `data` object of a token response, tolerating a flat body as well. */
function tokenData(payload) {
  const data = payload && typeof payload === 'object' ? payload.data : null
  if (data && typeof data === 'object' && !Array.isArray(data)) return data
  return payload && typeof payload === 'object' ? payload : {}
}

/** Turn a v2 token payload into the normalised result every caller receives. */
function parseTokenResult(payload, now) {
  const data = tokenData(payload)
  const accessToken = asString(data.access_token ?? data.accessToken)
  const refreshToken = asString(data.refresh_token ?? data.refreshToken)
  if (!accessToken) {
    throw oauthError('oauth-empty-token', '飞书令牌接口没有返回 access_token —— 需要重新授权')
  }
  const expiresIn = Number(data.expires_in ?? data.expiresIn)
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : 0
  return {
    ok: true,
    accessToken,
    refreshToken,
    expiresAt,
    scope: asString(data.scope),
    raw: redactPayload(payload),
  }
}

/**
 * Exchange an authorization code for a session.
 *
 * `POST TOKEN_ENDPOINT` with
 * `{ grant_type: 'authorization_code', client_id, client_secret, code, redirect_uri }`.
 * Failures throw an Error whose `code` is `oauth-<server code>` (e.g.
 * `oauth-20029`) and whose message names the code plus one plain sentence - never a
 * token. `raw` in the result is redacted; the two token fields are the payload the
 * caller must persist.
 * @param {{ appId?: string, appSecret?: string, code?: string, redirectUri?: string,
 *   fetchImpl?: Function, now?: number, timeoutMs?: number }} [options]
 */
export async function exchangeCode(options = {}) {
  const {
    appId, appSecret, code, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const clientId = requireText(appId, 'appId')
  const clientSecret = requireText(appSecret, 'appSecret')
  const authCode = requireText(code, 'code')
  const redirect = requireText(options.redirectUri, 'redirectUri')
  const payload = await requestToken({
    body: {
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      code: authCode,
      redirect_uri: redirect,
    },
    fetchImpl,
    timeoutMs,
    secrets: [clientSecret, authCode],
  })
  return {
    ...parseTokenResult(payload, now),
    mustPersistRefreshToken: true,
    note: PERSIST_REFRESH_TOKEN_NOTE,
  }
}

/**
 * Refresh a session with its refresh token.
 *
 * `POST TOKEN_ENDPOINT` with
 * `{ grant_type: 'refresh_token', client_id, client_secret, refresh_token }`.
 *
 * **The caller must store the returned `refreshToken` back atomically** (see
 * `note` / `mustPersistRefreshToken`): the server has just invalidated the old one,
 * so a caller that ignores the result has a session that fails on the next call with
 * `code 20064`. `getAccessToken()` does that write-back itself; any other caller must
 * do the same or call `getAccessToken()` instead.
 * @param {{ appId?: string, appSecret?: string, refreshToken?: string,
 *   fetchImpl?: Function, now?: number, timeoutMs?: number }} [options]
 */
export async function refreshSession(options = {}) {
  const {
    appId, appSecret, refreshToken, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const clientId = requireText(appId, 'appId')
  const clientSecret = requireText(appSecret, 'appSecret')
  const token = requireText(refreshToken, 'refreshToken')
  const payload = await requestToken({
    body: {
      grant_type: 'refresh_token',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: token,
    },
    fetchImpl,
    timeoutMs,
    secrets: [clientSecret, token],
  })
  const result = parseTokenResult(payload, now)
  if (!result.refreshToken) {
    // Rotation is the point. A response without a new refresh token means the old
    // one may already be dead, so this is a failure - not "keep using the old value".
    throw oauthError('oauth-no-refresh-token',
      '飞书刷新接口没有返回新的 refresh_token —— 需要重新授权（旧的可能已失效）')
  }
  return { ...result, mustPersistRefreshToken: true, note: PERSIST_REFRESH_TOKEN_NOTE }
}

/**
 * Normalise a stored session, or `null` when it is not usable.
 *
 * Accepts snake_case as well as camelCase and drops unknown fields, so a stray
 * `client_secret` someone once wrote into the file is never honoured again. A
 * session with an access token but no refresh token is kept: it works until it
 * expires (that is what a session without `offline_access` looks like).
 */
export function normalizeSession(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const accessToken = asString(raw.accessToken ?? raw.access_token)
  const refreshToken = asString(raw.refreshToken ?? raw.refresh_token)
  if (!accessToken && !refreshToken) return null
  const expiresAt = Number(raw.expiresAt ?? raw.expires_at)
  const updatedAt = Number(raw.updatedAt ?? raw.updated_at)
  return {
    accessToken,
    refreshToken,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
    scope: asString(raw.scope),
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
  }
}

/**
 * Read `<DSH_HOME>/feishu/session.json`.
 *
 * A missing file or an unusable/corrupt document both read as `null` ("no session" -
 * the honest outcome is to authorise again) and the file is left on disk for
 * inspection. A file we cannot read at all is reported instead of being reported as
 * "no session", because those are different facts.
 * @param {string} dshHome
 * @returns {Promise<null | { accessToken: string, refreshToken: string, expiresAt: number,
 *   scope: string, updatedAt: number }>}
 */
export async function readSession(dshHome) {
  const file = sessionPath(dshHome)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw oauthError('session-unreadable',
      `飞书：会话文件读不出来（${error?.code ?? 'unknown'}）—— 需要重新授权`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  return normalizeSession(parsed)
}

/**
 * Write the session atomically (tmp + rename).
 *
 * Token fields are what a session is for; `secret`/`password` fields are refused so
 * an accidental spread of the app config cannot persist the app secret to disk. A
 * session with neither token is refused too: writing it would destroy a working one.
 * @param {string} dshHome
 * @param {Record<string, unknown>} session
 */
export async function writeSession(dshHome, session) {
  const input = session && typeof session === 'object' && !Array.isArray(session) ? session : {}
  for (const key of Object.keys(input)) {
    if (/token$/i.test(key)) continue
    if (/(secret|password)/i.test(key)) {
      const error = new Error(
        `飞书：${key} 不进会话文件（会话只存 access_token / refresh_token）`,
      )
      error.code = 'SECRET_NOT_STORED_HERE'
      throw error
    }
  }
  const normalized = normalizeSession(input)
  if (!normalized) {
    const error = new Error('飞书：会话至少要有一个 accessToken 或 refreshToken，否则不写（会覆盖掉可用的那条）')
    error.code = 'INVALID_SESSION'
    throw error
  }
  await writeJsonAtomic(sessionPath(dshHome), normalized)
  return normalized
}

/**
 * The one call site plugins should use to obtain a user access token.
 *
 * Reads `appId` from the settings file, then:
 *   - access token still valid for more than `REFRESH_MARGIN_MS` -> returned as is;
 *   - otherwise refresh, and **write the rotated session back atomically inside this
 *     same call**. If that write fails the call throws (`session-write-failed`)
 *     rather than reporting success with a token that is no longer refreshable.
 *
 * Failures are explicit rather than silently returning a stale token:
 * `no-session` / `not-configured` / `token-expired` / `session-write-failed`, each
 * with a plain sentence; `token-expired` and `session-write-failed` say 需要重新授权.
 * `writeSessionImpl` is a test seam - production callers leave it alone.
 * @param {{ dshHome?: string, appSecret?: string, fetchImpl?: Function, now?: number,
 *   timeoutMs?: number, writeSessionImpl?: Function }} [options]
 * @returns {Promise<{ accessToken: string, session: object, refreshed: boolean }>}
 */
export async function getAccessToken(options = {}) {
  const {
    dshHome, appSecret, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS,
    writeSessionImpl = writeSession,
  } = options
  const now = typeof options.now === 'number' ? options.now : Date.now()
  if (!dshHome) throw oauthError('not-configured', '飞书：getAccessToken 需要 dshHome 才能定位会话文件')

  const settings = await readSettings(dshHome)
  const session = await readSession(dshHome)
  if (!session) {
    throw oauthError('no-session', '飞书：还没有可用会话 —— 需要重新授权（先走一遍 v2 授权流程）')
  }

  const expiresAt = Number(session.expiresAt) || 0
  const usable = Boolean(session.accessToken) && expiresAt - now > REFRESH_MARGIN_MS
  if (usable) return { accessToken: session.accessToken, session, refreshed: false }

  if (!settings.appId) {
    throw oauthError('not-configured', '飞书：settings.json 里还没填 appId —— 先在设置页填上，再跑授权')
  }
  const clientSecret = typeof appSecret === 'string' ? appSecret.trim() : ''
  if (!clientSecret) {
    throw oauthError('not-configured',
      `飞书：没有 appSecret（它只从宿主凭据服务读，键 ${APP_SECRET_CREDENTIAL_KEY}）—— 无法刷新令牌`)
  }
  if (!session.refreshToken) {
    throw oauthError('token-expired',
      '飞书：本地 access_token 已过期，而这条会话没有 refresh_token —— 需要重新授权（授权时带上 offline_access）')
  }

  let refreshed
  try {
    refreshed = await refreshSession({
      appId: settings.appId,
      appSecret: clientSecret,
      refreshToken: session.refreshToken,
      fetchImpl,
      now,
      timeoutMs,
    })
  } catch (error) {
    const upstream = error?.code ?? 'unknown'
    // `refreshSession()` -> `requestToken()` already carries the server's numeric
    // `code` on `upstreamCode`; the catch used to overwrite it with the stringified
    // `'oauth-20064'`. Callers branch on the number (and it is the fact the server
    // stated), so keep it when present and only fall back to parsing the `code`.
    const upstreamCode = typeof error?.upstreamCode === 'number'
      ? error.upstreamCode
      : (() => {
        const matched = /^oauth-(\d+)$/.exec(String(upstream))
        return matched ? Number(matched[1]) : upstream
      })()
    const detail = scrubText(error?.message ?? '', [clientSecret, session.refreshToken, session.accessToken])
    throw oauthError('token-expired',
      `飞书：令牌刷新失败（${upstream}）—— 需要重新授权。${detail}`,
      { upstreamCode })
  }

  const next = {
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken || session.refreshToken,
    expiresAt: refreshed.expiresAt,
    scope: refreshed.scope || session.scope,
    updatedAt: now,
  }
  try {
    await writeSessionImpl(dshHome, next)
  } catch (error) {
    const detail = scrubText(error?.message ?? '', [
      clientSecret, refreshed.refreshToken, refreshed.accessToken, session.refreshToken,
    ])
    // The rotation already happened upstream, so the token on disk is dead either way.
    // Never fall back to the old value: that is the silent failure this file exists to
    // prevent (next call -> 400 code 20064).
    throw oauthError('session-write-failed',
      `飞书：新的 refresh_token 没能写回磁盘（${error?.code ?? 'unknown'}）—— 需要重新授权。${detail}`)
  }
  return { accessToken: next.accessToken, session: next, refreshed: true }
}

/**
 * Does this failure mean the stored session can never work again without a fresh
 * user authorization? Only those failures should turn the tab into the connect
 * card; a network blip or a 5xx must stay a retryable error.
 *
 * `getAccessToken()` wraps every refresh failure as `token-expired` and keeps the
 * upstream reason on `upstreamCode` (a number for Feishu's own codes such as
 * 20037 / 20064, or a string such as `oauth-network` / `oauth-http-500`).
 */
export function needsReauth(error) {
  const code = String(error?.code ?? '')
  if (code === 'no-session' || code === 'session-write-failed' || code === 'session-unreadable') return true
  if (code !== 'token-expired') return false
  const upstream = error?.upstreamCode
  if (typeof upstream === 'number') return true
  if (upstream === 'oauth-no-refresh-token' || upstream === 'oauth-empty-token') return true
  if (typeof upstream === 'string' && /^oauth-http-4\d\d$/.test(upstream)) return true
  return false
}

/**
 * Validate (and if needed refresh) the stored session for the panel.
 * Returns `{ ok, expiresAt, reauthRequired, error }`; never throws.
 */
export async function checkSession({ dshHome, appSecret, fetchImpl, now } = {}) {
  try {
    const fresh = await getAccessToken({ dshHome, appSecret, fetchImpl, now })
    return { ok: true, expiresAt: Number(fresh?.session?.expiresAt) || 0, reauthRequired: false, error: null }
  } catch (error) {
    return { ok: false, expiresAt: 0, reauthRequired: needsReauth(error), error }
  }
}
