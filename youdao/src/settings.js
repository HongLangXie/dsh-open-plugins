/**
 * Settings file + the cookie credential for the youdao plugin.
 *
 * Two stores, deliberately split:
 *
 *   1. `<DSH_HOME>/youdao/settings.json` - readOnly / timeoutMs /
 *      requestIntervalMs / maxReadChars. Plain JSON, safe to show, safe to back
 *      up.
 *   2. The **cookie** - never a file of ours. It goes into the host
 *      `credentials` service as one record under the fixed key
 *      `youdao/cookie`, in the only shape that store admits
 *      (`kind: 'api-key'` + `key`). It is read back at request time and never
 *      returned to a caller or written to a log.
 *
 * The profile's `config` is a **default layer** (plugin spec 7): a value in the
 * file wins, so editing settings does not fight the profile.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { loginOf } from './cookie.js'
import { redact, redactUrl } from './redact.js'

/** Plugin work dir under DSH_HOME, same as the plugin short name. */
export const WORK_DIR_NAME = 'youdao'

/** Where pre-append copies live: `<DSH_HOME>/youdao/backups/`. */
export const BACKUP_DIR_NAME = 'backups'

/** Credential scope: how this plugin's records show up in the credentials list. */
export const CREDENTIAL_SCOPE = 'youdao'

/** The single record key this plugin owns. */
export const CREDENTIAL_KEY = `${CREDENTIAL_SCOPE}/cookie`

export const DEFAULT_TIMEOUT_MS = 30_000
export const MIN_TIMEOUT_MS = 1_000
export const MAX_TIMEOUT_MS = 120_000

/**
 * Youdao's personal API is rate limited and the threshold is not published, so
 * requests are serial and spaced. 300ms is the floor, not a suggestion.
 */
export const DEFAULT_REQUEST_INTERVAL_MS = 300
export const MIN_REQUEST_INTERVAL_MS = 300
export const MAX_REQUEST_INTERVAL_MS = 10_000

export const DEFAULT_MAX_READ_CHARS = 20_000
export const MIN_MAX_READ_CHARS = 1_000
export const MAX_MAX_READ_CHARS = 200_000

/**
 * Local browser-control bridge (docs/设计/youdao.md "浏览器会话模式").
 *
 * The token is **not a secret**: it is the value this plugin and the bridge
 * ship with (the bridge writes it in its own `cordis.patch.yml`), so it lives in
 * the settings file like any other switch. The *page's* session cookie stays in
 * the browser and never reaches this plugin.
 */
export const BRIDGE_DEFAULT_PORT = 9777
export const BRIDGE_DEFAULT_TOKEN = 'dsh-local'
export const BRIDGE_DEFAULT_TIMEOUT_MS = 20_000
export const BRIDGE_MAX_TIMEOUT_MS = 300_000
const MIN_BRIDGE_PORT = 1
const MAX_BRIDGE_PORT = 65_535

/**
 * The account name typed on the settings page, kept in `settings.json` because
 * it is **not** a secret. Its password lives in the credentials service under
 * `youdao/account` (see account.js): the two halves of one login are never in
 * the same store.
 */
export const DEFAULT_ACCOUNT_USERNAME = ''
const MAX_ACCOUNT_USERNAME_CHARS = 200

/**
 * Local read-only mode (0.4.0, docs/设计/youdao.md "本地只读模式").
 *
 * `localEnabled` is the switch; `localDbRoot` is `''` for auto-detection of
 * `%APPDATA%\ynote-desktop`. Neither is a secret: the setting only says which
 * directory to read, and the databases themselves are read-only.
 */
export const DEFAULT_LOCAL_ENABLED = true
export const DEFAULT_LOCAL_DB_ROOT = ''
const MAX_LOCAL_DB_ROOT_CHARS = 1_000

export const DEFAULT_SETTINGS = Object.freeze({
  // Read-only by default: the write tools refuse until this is explicitly off.
  readOnly: true,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  requestIntervalMs: DEFAULT_REQUEST_INTERVAL_MS,
  maxReadChars: DEFAULT_MAX_READ_CHARS,
  bridgeEnabled: true,
  bridgePort: BRIDGE_DEFAULT_PORT,
  bridgeToken: BRIDGE_DEFAULT_TOKEN,
  accountUsername: DEFAULT_ACCOUNT_USERNAME,
  localEnabled: DEFAULT_LOCAL_ENABLED,
  localDbRoot: DEFAULT_LOCAL_DB_ROOT,
})

/**
 * Resolve DSH_HOME the same way the host does: the environment variable wins,
 * otherwise `~/.dsh`. An explicit injection point exists for tests.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env.DSH_HOME?.trim()
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(homedir(), '.dsh')
}

/** `<DSH_HOME>/youdao` */
export function pluginDir(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME)
}

/** `<DSH_HOME>/youdao/settings.json` */
export function settingsFile(dshHome) {
  return path.join(pluginDir(dshHome), 'settings.json')
}

/** `<DSH_HOME>/youdao/backups` */
export function backupsDir(dshHome) {
  return path.join(pluginDir(dshHome), BACKUP_DIR_NAME)
}

function asBoolean(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  // YAML and the panel both like strings; "false" must not become true.
  const text = String(value).trim().toLowerCase()
  if (text === 'false' || text === '0' || text === 'no') return false
  if (text === 'true' || text === '1' || text === 'yes') return true
  return fallback
}

/**
 * Clamp a timeout into a range where it is still a timeout. `0` and negatives
 * fall back to the default instead of meaning "no limit".
 * @param {unknown} value
 */
export function clampTimeoutMs(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms < MIN_TIMEOUT_MS) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.round(ms))
}

/**
 * Clamp the gap between two requests. Below {@link MIN_REQUEST_INTERVAL_MS} the
 * partner API starts answering with failures instead of data, so a smaller
 * value is raised, never honoured.
 * @param {unknown} value
 */
export function clampRequestIntervalMs(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_REQUEST_INTERVAL_MS
  const ms = Number(value)
  if (!Number.isFinite(ms)) return DEFAULT_REQUEST_INTERVAL_MS
  return Math.min(MAX_REQUEST_INTERVAL_MS, Math.max(MIN_REQUEST_INTERVAL_MS, Math.round(ms)))
}

/**
 * Clamp how much note text one read may return.
 * @param {unknown} value
 */
export function clampMaxReadChars(value) {
  const chars = Number(value)
  if (!Number.isFinite(chars) || chars < MIN_MAX_READ_CHARS) return DEFAULT_MAX_READ_CHARS
  return Math.min(MAX_MAX_READ_CHARS, Math.round(chars))
}

/** Loopback port of the bridge; anything outside 1..65535 falls back. */
export function clampBridgePort(value) {
  const port = Number(value)
  if (!Number.isFinite(port)) return BRIDGE_DEFAULT_PORT
  const whole = Math.round(port)
  if (whole < MIN_BRIDGE_PORT || whole > MAX_BRIDGE_PORT) return BRIDGE_DEFAULT_PORT
  return whole
}

/** Per-command budget handed to the bridge; the bridge's own hard cap is 300s. */
export function clampBridgeTimeoutMs(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms < 1000) return BRIDGE_DEFAULT_TIMEOUT_MS
  return Math.min(BRIDGE_MAX_TIMEOUT_MS, Math.round(ms))
}

/** The bridge token: trimmed, default when empty (it is not a secret). */
export function normalizeBridgeToken(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text || BRIDGE_DEFAULT_TOKEN
}

/**
 * The account name shown on the settings page: trimmed, bounded, `''` when it is
 * not a string. It is not a secret, so it needs no credential store - but it is
 * also not a value anything may trust, hence the clamp.
 * @param {unknown} value
 */
export function clampAccountUsername(value) {
  if (typeof value !== 'string') return DEFAULT_ACCOUNT_USERNAME
  return value.trim().slice(0, MAX_ACCOUNT_USERNAME_CHARS)
}

/**
 * The local database root. Empty means "auto-detect `%APPDATA%\ynote-desktop`",
 * which is the common case; an explicit path is only for a non-standard client
 * install or a test. Not a secret, so it lives in the file like `bridgePort`.
 * @param {unknown} value
 */
export function normalizeLocalDbRoot(value) {
  if (typeof value !== 'string') return DEFAULT_LOCAL_DB_ROOT
  return value.trim().slice(0, MAX_LOCAL_DB_ROOT_CHARS)
}

/** Turn arbitrary input into a complete, legal settings object. */
export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    readOnly: asBoolean(input.readOnly, DEFAULT_SETTINGS.readOnly),
    timeoutMs: clampTimeoutMs(input.timeoutMs),
    requestIntervalMs: clampRequestIntervalMs(input.requestIntervalMs),
    maxReadChars: clampMaxReadChars(input.maxReadChars),
    bridgeEnabled: asBoolean(input.bridgeEnabled, DEFAULT_SETTINGS.bridgeEnabled),
    bridgePort: clampBridgePort(input.bridgePort),
    bridgeToken: normalizeBridgeToken(input.bridgeToken),
    accountUsername: clampAccountUsername(input.accountUsername),
    localEnabled: asBoolean(input.localEnabled, DEFAULT_SETTINGS.localEnabled),
    localDbRoot: normalizeLocalDbRoot(input.localDbRoot),
  }
}

/**
 * File settings win over profile config; a field absent from the file falls
 * back to the profile. "Was it set" is decided on the **raw** file object, not
 * on the normalised one - normalisation fills every field with a default, which
 * would look like a configured value.
 * @param {object} rawFile raw contents of settings.json
 * @param {object} [configDefaults] the profile's `config`
 */
export function mergeConfig(rawFile, configDefaults) {
  const file = rawFile && typeof rawFile === 'object' ? rawFile : {}
  const config = configDefaults && typeof configDefaults === 'object' ? configDefaults : {}
  const pick = (key) => {
    if (Object.prototype.hasOwnProperty.call(file, key) && file[key] !== undefined) return file[key]
    return config[key]
  }
  return normalizeSettings({
    readOnly: pick('readOnly'),
    timeoutMs: pick('timeoutMs'),
    requestIntervalMs: pick('requestIntervalMs'),
    maxReadChars: pick('maxReadChars'),
    bridgeEnabled: pick('bridgeEnabled'),
    bridgePort: pick('bridgePort'),
    bridgeToken: pick('bridgeToken'),
    accountUsername: pick('accountUsername'),
    localEnabled: pick('localEnabled'),
    localDbRoot: pick('localDbRoot'),
  })
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    // A corrupt file must not brick the plugin, but silently discarding the
    // user's input would be worse: say which file and why.
    throw new Error(`youdao: 设置文件读不出来（${file}）：${redactUrl(error?.message ?? error)}`)
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

/** Raw contents of the settings file (missing file = `{}`). */
export async function readRawSettings(dshHome) {
  const parsed = await readJson(settingsFile(dshHome))
  return parsed && typeof parsed === 'object' ? parsed : {}
}

/** Read the settings file, merged with defaults. */
export async function readSettingsFile(dshHome) {
  return normalizeSettings(await readRawSettings(dshHome))
}

/** Settings = settings file on top of the profile config. */
export async function loadSettings(dshHome, config) {
  return mergeConfig(await readRawSettings(dshHome), config)
}

/**
 * Patch the settings file (merge + atomic write). Cookie-shaped fields are
 * refused here on purpose: the credential has exactly one legal home.
 * @param {string} dshHome
 * @param {object} patch
 */
export async function writeSettingsFile(dshHome, patch) {
  const body = patch && typeof patch === 'object' ? patch : {}
  for (const key of Object.keys(body)) {
    if (/cookie|cstk/i.test(key)) {
      const error = new Error(`youdao: ${key} 不进设置文件，请走 youdao_auth_set（凭据服务）`)
      error.code = 'SECRET_NOT_STORED_HERE'
      throw error
    }
  }
  const current = await readRawSettings(dshHome)
  const merged = normalizeSettings({ ...current, ...body })
  await writeJsonAtomic(settingsFile(dshHome), merged)
  return merged
}

/**
 * The host credential service, or `undefined` when this profile has none.
 *
 * Soft dependency: without it the plugin still loads and can report "no
 * cookie"/"no password", so it must NOT be in the plugin-level inject list. It is
 * reached through the optional path `ctx.get('credentials')`. Exported because
 * account.js must obey the same rule instead of inventing a second one.
 * @param {object} ctx cordis host context
 */
export function credentialsOf(ctx) {
  return typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
}

/** Is the host credential store present in this profile? */
export function credentialsAvailable(ctx) {
  return Boolean(credentialsOf(ctx))
}

/**
 * The one shape the host credentials store admits for an api-key record:
 * `kind` plus `key`. It validates on read, so extra fields (`version`,
 * `secret`, `username`) would make the whole store unreadable on the next boot.
 * @param {string} cookie normalised `k=v; k=v` header
 * @returns {{ kind: 'api-key', key: string }}
 */
export function credentialRecordFor(cookie) {
  return { kind: 'api-key', key: cookie }
}

/**
 * Read the stored cookie.
 *
 * The returned `cookie` is a secret: it is handed to the request builder and to
 * `redact()`, and nothing else. Tool results must only carry `configured` /
 * `login`.
 * @returns {Promise<{ cookie: string, configured: boolean, unavailable: boolean, login: string, error?: string }>}
 */
export async function readCookie(ctx) {
  const credentials = credentialsOf(ctx)
  if (!credentials) return { cookie: '', configured: false, unavailable: true, login: '' }
  let record
  try {
    record = await credentials.readRecord(CREDENTIAL_KEY)
  } catch (error) {
    return {
      cookie: '',
      configured: false,
      unavailable: false,
      login: '',
      error: redact(error?.message ?? error),
    }
  }
  const cookie = typeof record?.key === 'string' ? record.key : ''
  return { cookie, configured: cookie.length > 0, unavailable: false, login: loginOf(cookie) }
}

/**
 * Store the cookie. An empty value is a refusal, not a clear - clearing has its
 * own function, so "I sent an empty form field" cannot wipe a working session.
 * @param {object} ctx
 * @param {string} cookie already normalised by `parseCookieInput`
 */
export async function writeCookie(ctx, cookie) {
  const credentials = credentialsOf(ctx)
  if (!credentials) throw new Error('youdao: 宿主没有 credentials 服务，无法保存 cookie')
  const value = typeof cookie === 'string' ? cookie.trim() : ''
  if (!value) throw new Error('youdao: cookie 不能为空；要清除请用 youdao_auth_clear')
  await credentials.modifyRecord(CREDENTIAL_KEY, () => credentialRecordFor(value))
}

/** Delete the stored cookie. */
export async function clearCookie(ctx) {
  const credentials = credentialsOf(ctx)
  if (!credentials) throw new Error('youdao: 宿主没有 credentials 服务，无法清除 cookie')
  await credentials.deleteRecord(CREDENTIAL_KEY)
}

/**
 * The only shape settings ever take on their way out of the host: the cookie is
 * a boolean, never a value.
 * @param {object} settings merged settings
 * @param {{ configured?: boolean, unavailable?: boolean, login?: string }} cookieInfo
 */
export function redactedSettings(settings, cookieInfo = {}) {
  return {
    readOnly: settings?.readOnly !== false,
    timeoutMs: settings?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    requestIntervalMs: settings?.requestIntervalMs ?? DEFAULT_REQUEST_INTERVAL_MS,
    maxReadChars: settings?.maxReadChars ?? DEFAULT_MAX_READ_CHARS,
    // The bridge token is a shared constant, not a credential: shown as-is.
    bridgeEnabled: settings?.bridgeEnabled !== false,
    bridgePort: clampBridgePort(settings?.bridgePort),
    bridgeToken: normalizeBridgeToken(settings?.bridgeToken),
    localEnabled: settings?.localEnabled !== false,
    localDbRoot: normalizeLocalDbRoot(settings?.localDbRoot),
    cookie: {
      configured: cookieInfo.configured === true,
      unavailable: cookieInfo.unavailable === true,
      login: cookieInfo.login ?? '',
    },
  }
}
