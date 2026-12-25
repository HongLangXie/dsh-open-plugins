/**
 * Settings + credentials store for the github plugin. Several accounts, each
 * with a PAT alias, and **two files, deliberately split**:
 *
 *   1. `<DSH_HOME>/github/settings.json` - accounts (`alias` / `login` /
 *      `apiBase`), `defaultAccount`, `readOnly`, `timeoutMs`. Plain JSON, safe
 *      to show, safe to back up. It never holds a token.
 *   2. The **token** - never a file of ours. One host `credentials` record per
 *      alias under the fixed key `github/<alias>`, in the single shape the host
 *      store admits (`kind: 'api-key'` + `key`).
 *
 * The profile's `config` is a **default layer** only (plugin spec 7): the file
 * wins when it has a value, so a file written by a tool does not have to fight
 * the profile.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { redactUrl } from './redact.js'

/** Plugin work dir under DSH_HOME, same as the plugin short name. */
export const WORK_DIR_NAME = 'github'

/** Credential scope: how this plugin's records show up in the credentials list. */
export const CREDENTIAL_SCOPE = 'github'

/** The public API root; GitHub Enterprise sets apiBase to `https://host/api/v3`. */
export const DEFAULT_API_BASE = 'https://api.github.com'

export const DEFAULT_TIMEOUT_MS = 30_000
export const MIN_TIMEOUT_MS = 1_000
export const MAX_TIMEOUT_MS = 120_000

/** How many aliases the settings file holds. */
export const MAX_ACCOUNTS = 8

/** Alias charset: lowercase letters, digits, `_` and `-` (used in a record key). */
export const ALIAS_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/

export const DEFAULT_SETTINGS = Object.freeze({
  accounts: Object.freeze([]),
  defaultAccount: '',
  // Default read-only. The two write tools refuse until this is explicitly
  // turned off .
  readOnly: true,
  timeoutMs: DEFAULT_TIMEOUT_MS,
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

/** `<DSH_HOME>/github` */
export function pluginDir(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME)
}

/** `<DSH_HOME>/github/settings.json` */
export function settingsFile(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME, 'settings.json')
}

/** Credentials record key for one alias: `github/work`. */
export function credentialKeyOf(alias) {
  const key = normalizeAlias(alias)
  if (!key) throw new Error('github: 账户别名不合法，无法定位凭据记录')
  return `${CREDENTIAL_SCOPE}/${key}`
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback
}

function asBoolean(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  // YAML and forms both like strings; "false" must not become true.
  const text = String(value).trim().toLowerCase()
  if (text === 'false' || text === '0' || text === 'no') return false
  if (text === 'true' || text === '1' || text === 'yes') return true
  return fallback
}

/**
 * Clamp a timeout into a range where it is still a timeout. `0` and negatives
 * fall back to the default instead of meaning "no limit" - an unbounded request
 * is exactly what this plugin refuses to make.
 * @param {unknown} value
 */
export function clampTimeoutMs(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms < MIN_TIMEOUT_MS) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.round(ms))
}

/**
 * Normalise an alias: trimmed and lowercased, and `''` when it is not usable.
 * The alias is part of a credentials record key, so its charset is narrow on
 * purpose - a stray `/` or space would produce a key nobody can find again.
 * @param {unknown} value
 * @returns {string} '' when the input cannot be an alias
 */
export function normalizeAlias(value) {
  const text = asString(value).toLowerCase()
  return ALIAS_PATTERN.test(text) ? text : ''
}

/**
 * Normalise an API root: default when empty, scheme added when missing, no
 * trailing slash. `github.com` is folded onto `api.github.com` - that is a
 * well-known correction, not a guess about the protocol. A GitHub Enterprise
 * host keeps its own path (usually `/api/v3`).
 * @param {unknown} value
 * @returns {string} '' when the input cannot be a URL
 */
export function normalizeApiBase(value) {
  let text = asString(value)
  if (!text) return DEFAULT_API_BASE
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && !/^https?:\/\//i.test(text)) return ''
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`
  let url
  try {
    url = new URL(text)
  } catch {
    return ''
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
  if (!url.hostname) return ''
  const host = url.hostname.toLowerCase()
  if (host === 'github.com' || host === 'www.github.com') return DEFAULT_API_BASE
  const pathname = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${pathname === '/' ? '' : pathname}`
}

/**
 * Turn one raw account entry into the stored shape. `login` is not a secret, so
 * it lives here; `''` means "not known yet" and the tools report it as null.
 * @param {unknown} raw
 * @returns {{ alias: string, login: string, apiBase: string } | null}
 */
export function normalizeAccount(raw) {
  if (!raw || typeof raw !== 'object') return null
  const alias = normalizeAlias(raw.alias)
  if (!alias) return null
  return { alias, login: asString(raw.login), apiBase: normalizeApiBase(raw.apiBase) }
}

/**
 * Deduplicate accounts by alias (last one wins), drop unusable entries, cap the
 * list. Pulling the two aliases out of a bad file is the point: a half-written
 * settings file must not brick the plugin.
 * @param {unknown} value
 */
export function normalizeAccounts(value) {
  const raw = Array.isArray(value) ? value : []
  const byAlias = new Map()
  for (const item of raw) {
    const account = normalizeAccount(item)
    if (!account) continue
    byAlias.set(account.alias, account)
  }
  return [...byAlias.values()].slice(0, MAX_ACCOUNTS)
}

/** Turn arbitrary input into a complete, legal settings object. */
export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const accounts = normalizeAccounts(input.accounts)
  const wanted = normalizeAlias(input.defaultAccount)
  const defaultAccount = accounts.some((account) => account.alias === wanted)
    ? wanted
    : accounts.length ? accounts[0].alias : ''
  return {
    accounts,
    defaultAccount,
    readOnly: asBoolean(input.readOnly, DEFAULT_SETTINGS.readOnly),
    timeoutMs: clampTimeoutMs(input.timeoutMs),
  }
}

/**
 * File settings win over profile config. Whether a field "was set" is decided on
 * the **raw** file object, never on the normalised one - normalisation turns
 * `''` into a built-in default, which would then win over the profile and look
 * like a configured value that is really just "unset".
 */
export function mergeConfig(fileSettings, configDefaults) {
  const rawFile = fileSettings && typeof fileSettings === 'object' ? fileSettings : {}
  const rawConfig = configDefaults && typeof configDefaults === 'object' ? configDefaults : {}
  const file = normalizeSettings(rawFile)
  const fallback = normalizeSettings(rawConfig)
  const present = (key) => Object.prototype.hasOwnProperty.call(rawFile, key)
  return {
    accounts: file.accounts.length ? file.accounts : fallback.accounts,
    defaultAccount: file.accounts.length ? file.defaultAccount : fallback.defaultAccount,
    readOnly: present('readOnly') ? file.readOnly : fallback.readOnly,
    timeoutMs: present('timeoutMs') ? file.timeoutMs : fallback.timeoutMs,
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    // A corrupt settings file must not brick the plugin: say so instead of
    // silently discarding the user's input.
    throw new Error(`github: 设置文件读不出来（${file}）：${redactUrl(error?.message ?? error)}`)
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

/** Field names that mean "this is a secret"; they may not enter settings.json. */
const SECRET_FIELDS = ['token', 'pat', 'secret', 'password']

/**
 * Patch the settings file (merge + atomic write). A token is refused here on
 * purpose: it has exactly one legal home, `writeSecret()`.
 */
export async function writeSettingsFile(dshHome, patch) {
  const input = patch && typeof patch === 'object' ? patch : {}
  for (const key of Object.keys(input)) {
    if (SECRET_FIELDS.includes(key.toLowerCase())) {
      const error = new Error(`github: ${key} 不进设置文件，请走 writeSecret（凭据服务）`)
      error.code = 'SECRET_NOT_STORED_HERE'
      throw error
    }
  }
  const current = (await readJson(settingsFile(dshHome))) ?? {}
  const merged = normalizeSettings({ ...current, ...input })
  await writeJsonAtomic(settingsFile(dshHome), merged)
  return merged
}

function credentialsOf(ctx) {
  // Soft dependency: without the credentials service we can still read settings
  // and report "no token", so it must NOT be in the plugin-level inject list.
  return typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
}

/**
 * Read the stored token for one alias.
 * @returns {Promise<{ secret: string, configured: boolean, unavailable?: boolean, error?: string }>}
 * The secret is returned only to the request builder; never to a tool caller.
 */
export async function readSecret(ctx, alias) {
  const credentials = credentialsOf(ctx)
  if (!credentials) return { secret: '', configured: false, unavailable: true }
  let record
  try {
    record = await credentials.readRecord(credentialKeyOf(alias))
  } catch (error) {
    return { secret: '', configured: false, error: redactUrl(error?.message ?? error) }
  }
  // The host's api-key record carries the value in `key`. The `secret` branch
  // only keeps an older record readable; nothing writes that shape again.
  const secret = typeof record?.key === 'string' ? record.key
    : typeof record?.secret === 'string' ? record.secret : ''
  return { secret, configured: secret.length > 0 }
}

/**
 * The one shape the host credentials store admits for an api-key record:
 * `kind` plus `key`. It validates on read, so anything else makes
 * `.credentials.yaml` unreadable on the next boot and takes the whole
 * credentials service down with it.
 * @param {string} secret
 * @returns {{ kind: 'api-key', key: string }}
 */
export function credentialRecordFor(secret) {
  return { kind: 'api-key', key: secret }
}

/**
 * Store a token. An empty token is a refusal, not a clear - clearing has its own
 * function, so "I sent an empty form field" cannot wipe a working credential.
 */
export async function writeSecret(ctx, alias, secret) {
  const credentials = credentialsOf(ctx)
  if (!credentials) throw new Error('github: 宿主没有 credentials 服务，无法保存 PAT')
  const value = typeof secret === 'string' ? secret.trim() : ''
  if (!value) throw new Error('github: PAT 不能为空；要清除请用 github_account_remove')
  await credentials.modifyRecord(credentialKeyOf(alias), () => credentialRecordFor(value))
}

/** Delete the stored token for one alias. */
export async function clearSecret(ctx, alias) {
  const credentials = credentialsOf(ctx)
  if (!credentials) throw new Error('github: 宿主没有 credentials 服务，无法清除 PAT')
  await credentials.deleteRecord(credentialKeyOf(alias))
}

/**
 * The only shape settings ever take on their way out of the host: every token is
 * reported as a boolean, never as a value.
 */
export async function redactedView(ctx, settings) {
  const accounts = Array.isArray(settings?.accounts) ? settings.accounts : []
  const view = []
  for (const account of accounts) {
    const record = await readSecret(ctx, account.alias)
    view.push({
      alias: account.alias,
      login: account.login || null,
      apiBase: account.apiBase,
      isDefault: account.alias === settings?.defaultAccount,
      tokenConfigured: record.configured === true,
      unavailable: record.unavailable === true,
    })
  }
  return {
    accounts: view,
    accountCount: view.length,
    defaultAccount: settings?.defaultAccount || null,
    readOnly: settings?.readOnly !== false,
    timeoutMs: settings?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxAccounts: MAX_ACCOUNTS,
  }
}

/**
 * Pick the account a call should use: the named alias, else the default one,
 * else the only one that exists. Never guesses between several candidates.
 * @param {{ accounts?: object[], defaultAccount?: string }} settings
 * @param {unknown} alias
 * @returns {{ ok: true, account: object } | { ok: false, message: string }}
 */
export function resolveAccount(settings, alias) {
  const accounts = Array.isArray(settings?.accounts) ? settings.accounts : []
  if (!accounts.length) {
    return { ok: false, message: '还没存任何 GitHub 账户：先调用 github_account_add 存一个（alias + token）' }
  }
  const wanted = normalizeAlias(alias) || asString(alias).trim().toLowerCase()
  if (wanted) {
    const found = accounts.find((account) => account.alias === wanted)
    if (found) return { ok: true, account: found }
    const known = accounts.map((account) => account.alias).join('、')
    return { ok: false, message: `没有别名为 "${wanted}" 的账户（已存：${known}）；先用 github_accounts 看一遍` }
  }
  const fallback = accounts.find((account) => account.alias === settings?.defaultAccount) ?? accounts[0]
  return { ok: true, account: fallback }
}

/** Is there enough configuration to attempt a request? */
export function checkConfigured(account, secretInfo) {
  if (!account) return { ok: false, message: '还没存任何 GitHub 账户：先调用 github_account_add 存一个' }
  if (!account.apiBase) return { ok: false, message: `账户 ${account.alias} 没有可用的 apiBase（https://api.github.com 或 https://host/api/v3）` }
  if (!secretInfo?.configured) {
    if (secretInfo?.unavailable) {
      return { ok: false, message: `宿主没有 credentials 服务，读不到账户 ${account.alias} 的 PAT` }
    }
    return {
      ok: false,
      message: `账户 ${account.alias} 还没存 PAT：调用 github_account_add（alias="${account.alias}" + token + confirm=true）存一次；`
        + 'token 只进凭据服务，不会出现在任何返回值里',
    }
  }
  return { ok: true }
}
