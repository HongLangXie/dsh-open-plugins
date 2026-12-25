/**
 * Settings + credentials store for the yuque plugin.
 *
 * Two homes, deliberately split:
 *
 *   1. `<DSH_HOME>/yuque/settings.json` - defaultNamespace / readOnly /
 *      timeoutMs / requestIntervalMs / maxReadChars. Plain JSON, safe to show,
 *      safe to back up, **never** holds a credential.
 *   2. The **personal access token** - never a file of ours. One host
 *      `credentials` record under the fixed key `yuque/token`, in the single
 *      shape the host store admits (`kind: 'api-key'` + `key`).
 *
 * Why a token and not a cookie: Yuque has a documented personal access token
 * plus an official OpenAPI v2 (see docs/设计/yuque.md). A token does not occupy a
 * device slot, needs no browser, and cannot be invalidated by opening the web
 * client on another machine - the three things that made the previous
 * cookie-based note tool unusable.
 *
 * The profile's `config` is a **default layer** only (plugin spec 7): the file
 * wins when it has a value, so editing settings does not have to fight the
 * profile.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { redactUrl } from './redact.js'

/** Plugin work dir under DSH_HOME, same as the plugin short name. */
export const WORK_DIR_NAME = 'yuque'

/** Credential scope: how this plugin's records show up in the credentials list. */
export const CREDENTIAL_SCOPE = 'yuque'

/**
 * The one credential key this plugin owns. A constant, not derived from user
 * input: there is exactly one Yuque account per DSH install, and a fixed key
 * makes "is it configured" a one-line question.
 */
export const TOKEN_KEY = `${CREDENTIAL_SCOPE}/token`

export const DEFAULT_TIMEOUT_MS = 30_000
export const MIN_TIMEOUT_MS = 1_000
export const MAX_TIMEOUT_MS = 120_000

/**
 * Yuque does not publish an exact rate-limit threshold. The safe reading of
 * "we do not know" is "one request at a time, with a gap": every call made by
 * this plugin goes through a serial queue that keeps at least this much time
 * between requests. 300ms is the floor the docs assume.
 */
export const DEFAULT_REQUEST_INTERVAL_MS = 300
export const MIN_REQUEST_INTERVAL_MS = 300
export const MAX_REQUEST_INTERVAL_MS = 10_000

/** Default `maxChars` for a document body handed to a model. */
export const DEFAULT_MAX_READ_CHARS = 20_000
export const MIN_MAX_READ_CHARS = 1_000
export const MAX_MAX_READ_CHARS = 200_000

/**
 * The settings page loads a whole document for editing, so it must NOT get a
 * silently truncated body: saving a truncated body back would destroy the tail.
 * Above this hard cap the panel refuses with an actionable message instead.
 */
export const PANEL_MAX_BODY_CHARS = 400_000

export const DEFAULT_SETTINGS = Object.freeze({
  // Empty = "ask me / scan my first repos". Namespace looks like `login/repo`.
  defaultNamespace: '',
  // Default read-only. The three write tools refuse until this is explicitly
  // turned off (docs/设计/yuque.md, "两道门").
  readOnly: true,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  requestIntervalMs: DEFAULT_REQUEST_INTERVAL_MS,
  maxReadChars: DEFAULT_MAX_READ_CHARS,
})

/**
 * Resolve DSH_HOME the same way the host does: the environment variable wins,
 * otherwise `~/.dsh`. An explicit override exists for tests - a wrong guess here
 * would silently write settings into the wrong profile.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env.DSH_HOME?.trim()
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(homedir(), '.dsh')
}

/** `<DSH_HOME>/yuque` */
export function pluginDir(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME)
}

/** `<DSH_HOME>/yuque/settings.json` */
export function settingsFile(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME, 'settings.json')
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback
}

function asBoolean(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  // The panel and YAML both like strings; "false" must not become true.
  const text = String(value).trim().toLowerCase()
  if (text === 'false' || text === '0' || text === 'no') return false
  if (text === 'true' || text === '1' || text === 'yes') return true
  return fallback
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

/**
 * Clamp a timeout into a range where it is still a timeout. `0` and negatives
 * fall back to the default instead of meaning "no limit" - an unbounded request
 * is exactly what this plugin refuses to make.
 * @param {unknown} value
 */
export function clampTimeoutMs(value) {
  return clampInt(value, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
}

/** Clamp the inter-request gap; below the floor is raised, never honoured. */
export function clampRequestIntervalMs(value) {
  return clampInt(value, MIN_REQUEST_INTERVAL_MS, MAX_REQUEST_INTERVAL_MS, DEFAULT_REQUEST_INTERVAL_MS)
}

/** Clamp `maxReadChars` for `yuque_doc_get`. */
export function clampMaxReadChars(value) {
  return clampInt(value, MIN_MAX_READ_CHARS, MAX_MAX_READ_CHARS, DEFAULT_MAX_READ_CHARS)
}

/**
 * Normalise a knowledge-base namespace: `login/repo-name`.
 *
 * Only the leading/trailing separators and surrounding whitespace are touched.
 * The value ends up in a URL path, so each segment is percent-encoded later (see
 * `api.js`); a name with a space in it is therefore legal here and becomes `%20`
 * on the wire, which is exactly what Yuque expects.
 *
 * @param {unknown} value
 * @returns {string} '' when it cannot be a namespace
 */
export function normalizeNamespace(value) {
  return asString(value).replace(/^\/+|\/+$/g, '')
}

/**
 * Clamp a **per-call** `maxChars`. Unlike the setting there is no floor: an
 * explicit "give me 50 characters" is a request, not a misconfiguration.
 * @param {unknown} value
 */
export function clampMaxCharsForCall(value) {
  return clampInt(value, 1, MAX_MAX_READ_CHARS, DEFAULT_MAX_READ_CHARS)
}

/** Turn arbitrary input into a complete, legal settings object. */
export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    defaultNamespace: normalizeNamespace(input.defaultNamespace),
    readOnly: asBoolean(input.readOnly, DEFAULT_SETTINGS.readOnly),
    timeoutMs: clampTimeoutMs(input.timeoutMs),
    requestIntervalMs: clampRequestIntervalMs(input.requestIntervalMs),
    maxReadChars: clampMaxReadChars(input.maxReadChars),
  }
}

/**
 * File settings win over profile config; a field the file does not have falls
 * back to the profile. "Was it set" is decided on the **raw** file object, never
 * on the normalised one - normalisation turns `''` into the built-in default,
 * which would then win over the profile and look like a configured value that
 * is really just "unset".
 */
export function mergeConfig(fileSettings, configDefaults) {
  const rawFile = fileSettings && typeof fileSettings === 'object' ? fileSettings : {}
  const rawConfig = configDefaults && typeof configDefaults === 'object' ? configDefaults : {}
  const file = normalizeSettings(rawFile)
  const fallback = normalizeSettings(rawConfig)
  const present = (key) => Object.prototype.hasOwnProperty.call(rawFile, key)
  const hasText = (key) => typeof rawFile[key] === 'string' && rawFile[key].trim() !== ''
  return {
    defaultNamespace: hasText('defaultNamespace') ? file.defaultNamespace : fallback.defaultNamespace,
    readOnly: present('readOnly') ? file.readOnly : fallback.readOnly,
    timeoutMs: present('timeoutMs') ? file.timeoutMs : fallback.timeoutMs,
    requestIntervalMs: present('requestIntervalMs') ? file.requestIntervalMs : fallback.requestIntervalMs,
    maxReadChars: present('maxReadChars') ? file.maxReadChars : fallback.maxReadChars,
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    // A corrupt settings file must not brick the plugin: say so instead of
    // silently discarding the user's input.
    throw new Error(`yuque: 设置文件读不出来（${file}）：${redactUrl(error?.message ?? error)}`)
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

/** Read the settings file (missing file = defaults). */
export async function readSettingsFile(dshHome) {
  return normalizeSettings(await readJson(settingsFile(dshHome)))
}

/**
 * Patch the settings file (merge + atomic write). A token is refused here on
 * purpose: it has exactly one legal home, `writeToken()`.
 */
export async function writeSettingsFile(dshHome, patch) {
  if (patch && typeof patch === 'object' && ('token' in patch || 'secret' in patch)) {
    const error = new Error('yuque: 令牌不进设置文件，请走 writeToken（凭据服务）')
    error.code = 'SECRET_NOT_STORED_HERE'
    throw error
  }
  const current = (await readJson(settingsFile(dshHome))) ?? {}
  const merged = normalizeSettings({ ...current, ...(patch ?? {}) })
  await writeJsonAtomic(settingsFile(dshHome), merged)
  return merged
}

function credentialsOf(ctx) {
  // Soft dependency: without the credentials service we can still read and
  // report "no token", so it must NOT be in the plugin-level inject list.
  return typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
}

/**
 * The one shape the host credentials store admits for an api-key record:
 * `kind` plus `key` (optionally `env`). It validates on read, so anything else
 * makes `.credentials.yaml` unreadable on the next boot and takes the whole
 * credentials service down with it.
 * @param {string} token
 * @returns {{ kind: 'api-key', key: string }}
 */
export function credentialRecordFor(token) {
  return { kind: 'api-key', key: token }
}

/**
 * Read the stored token.
 *
 * @returns {Promise<{ token: string, configured: boolean, unavailable?: boolean, error?: string }>}
 * The token is returned only to the request builder; never to a tool/panel
 * caller (those see `configured: true`).
 */
export async function readToken(ctx) {
  const credentials = credentialsOf(ctx)
  if (!credentials) return { token: '', configured: false, unavailable: true }
  let record
  try {
    record = await credentials.readRecord(TOKEN_KEY)
  } catch (error) {
    return { token: '', configured: false, error: redactUrl(error?.message ?? error) }
  }
  const token = typeof record?.key === 'string' ? record.key : ''
  return { token, configured: token.length > 0 }
}

/**
 * Store the token. An empty value is a refusal, not a clear - clearing has its
 * own function, so "I sent an empty form field" cannot wipe a working credential
 * by accident.
 */
export async function writeToken(ctx, token) {
  const credentials = credentialsOf(ctx)
  if (!credentials) throw new Error('yuque: 宿主没有 credentials 服务，无法保存令牌')
  const value = typeof token === 'string' ? token.trim() : ''
  if (!value) throw new Error('yuque: 令牌不能为空；粘贴一次语雀 设置 → 令牌 生成的那串字符')
  await credentials.modifyRecord(TOKEN_KEY, () => credentialRecordFor(value))
}

/** Delete the stored token. */
export async function clearToken(ctx) {
  const credentials = credentialsOf(ctx)
  if (!credentials) throw new Error('yuque: 宿主没有 credentials 服务，无法清除令牌')
  await credentials.deleteRecord(TOKEN_KEY)
}

/**
 * Is there enough configuration to attempt a request? A missing token is the
 * only hard blocker: the API root is fixed and does not need configuring.
 * @param {{ configured?: boolean }} tokenInfo
 */
export function checkConfigured(tokenInfo) {
  if (tokenInfo?.configured) return { ok: true, message: '' }
  if (tokenInfo?.unavailable) {
    return { ok: false, message: '宿主没有 credentials 服务，读不到语雀令牌（当前 profile 禁用了凭据服务？）' }
  }
  return {
    ok: false,
    message: '还没保存语雀令牌：去语雀网页 设置 → 令牌 生成一个个人访问令牌，再用 yuque_token_set 存一次（只写不读回）',
  }
}

/** Empty-input guard shared by tools and the panel. */
export function requireTokenText(value) {
  const token = typeof value === 'string' ? value.trim() : ''
  if (!token) {
    throw new Error('yuque: 令牌不能为空：去语雀网页 设置 → 令牌 生成一个个人访问令牌，粘贴一次')
  }
  if (token.length < 8) {
    throw new Error('yuque: 这不像一个令牌（太短）：语雀的个人访问令牌是一串 40 位左右的字符')
  }
  return token
}
