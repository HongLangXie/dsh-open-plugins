/**
 * Settings + credentials for the webvault plugin.
 *
 * Two homes, deliberately split (the same discipline the jira plugin uses):
 *
 *   1. `<DSH_HOME>/webvault/settings.json` - the sites (short name, login URL,
 *      username, notes, login hints) and the recipes. Plain JSON: safe to show,
 *      safe to back up, safe to diff.
 *   2. The **password** of each site - never a file of ours. It goes into the
 *      host `credentials` service as one record under the fixed key
 *      `webvault/<site>` and is read back only when a caller explicitly asks
 *      for it (`webvault_site_get` with `reveal: true`).
 *
 * The profile's `config` is a **default layer** only (plugin spec 7): the file
 * wins when it has a value, so editing through `webvault_configure` never has to
 * fight the profile.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import { redact } from './redact.js'

/** Plugin work dir under DSH_HOME: same as the plugin short name. */
export const WORK_DIR_NAME = 'webvault'

/** Bumped only for a shape change that needs a migration; read for diagnosis. */
export const SETTINGS_VERSION = 1

/** Credential namespace: how this plugin's records show up in the credentials list. */
export const CREDENTIAL_SCOPE = 'webvault'

export const DEFAULT_TIMEOUT_MS = 30_000
export const MIN_TIMEOUT_MS = 1_000
export const MAX_TIMEOUT_MS = 120_000

/** Site names: short, lowercase, no separators that would break the credential key. */
export const SITE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,38}[a-z0-9])?$/

export const MAX_STEPS = 40
export const MAX_STEP_LENGTH = 500
export const MAX_LOGIN_HINTS = 10
export const MAX_HINT_LENGTH = 200
export const MAX_NOTES_LENGTH = 1_000
export const MAX_EXPECT_LENGTH = 300

export const DEFAULT_SETTINGS = Object.freeze({
  defaultSite: '',
  timeoutMs: DEFAULT_TIMEOUT_MS,
  // Recipes that are not read-only (they press 提交/保存/删除) are refused unless
  // the user turns this on. Off by default: "帮我看一眼" is the 95% case.
  allowWritesInRecipes: false,
})

/**
 * Resolve DSH_HOME the same way the host does: the environment variable wins,
 * otherwise `~/.dsh`. Tests inject it; a wrong guess here would write the
 * settings into the wrong profile.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env.DSH_HOME?.trim()
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(homedir(), '.dsh')
}

/** `<DSH_HOME>/webvault` */
export function pluginDir(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME)
}

/** `<DSH_HOME>/webvault/settings.json` */
export function settingsFile(dshHome) {
  return path.join(pluginDir(dshHome), 'settings.json')
}

/**
 * Credentials record key for one site: `webvault/<site>`.
 * One record per site, because that is the unit a user revokes.
 * @param {string} site already normalised
 */
export function credentialKeyOf(site) {
  return `${CREDENTIAL_SCOPE}/${site}`
}

function asString(value) {
  return typeof value === 'string' ? value.trim() : ''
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

/**
 * A site name is the identity of everything else (file key, credential key,
 * recipe bucket), so it is normalised once here: lowercase, trimmed, and only
 * the characters that survive being used as a key.
 * @param {unknown} value
 * @returns {string} '' when the input cannot be a site name
 */
export function normalizeSiteName(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return SITE_NAME_PATTERN.test(text) ? text : ''
}

/**
 * Normalise a login-page URL. Unlike an API root this **keeps path and query**
 * (`/login?redirect=/home` is a normal thing to paste), drops only the fragment,
 * and adds `https://` when the scheme is missing.
 * @param {unknown} value
 * @returns {string} '' when the input cannot be a URL
 */
export function normalizeLoginUrl(value) {
  let text = asString(value)
  if (!text) return ''
  // A scheme we do not speak must be refused, not "repaired" into `https://ftp//x`.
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
  url.hash = ''
  if (url.pathname === '/' && !url.search) return url.origin
  return url.toString()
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
 * Login hints are typed by hand and the model reads them: accept one string
 * (split on newlines / semicolons) or an array, keep the order, drop empties.
 * @param {unknown} value
 * @returns {string[]} at most {@link MAX_LOGIN_HINTS} hints
 */
export function normalizeLoginHints(value) {
  const raw = Array.isArray(value) ? value
    : typeof value === 'string' ? value.split(/\r?\n|[；;]/)
      : []
  const hints = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const hint = item.trim().slice(0, MAX_HINT_LENGTH)
    if (!hint || hints.includes(hint)) continue
    hints.push(hint)
    if (hints.length >= MAX_LOGIN_HINTS) break
  }
  return hints
}

/**
 * A recipe step is "natural language + an optional selector", stored verbatim so
 * a human can read the recipe and a model can execute it. Order is the contract:
 * never sort, never de-duplicate.
 * @param {unknown} value array of strings (a single string is split on newlines)
 * @returns {string[]} trimmed, non-empty, at most {@link MAX_STEPS} steps
 */
export function normalizeRecipeSteps(value) {
  const raw = Array.isArray(value) ? value
    : typeof value === 'string' ? value.split(/\r?\n/)
      : []
  const steps = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const step = item.trim().slice(0, MAX_STEP_LENGTH)
    if (!step) continue
    steps.push(step)
    if (steps.length >= MAX_STEPS) break
  }
  return steps
}

function normalizeSiteEntry(raw, name) {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    site: name,
    // Kept even when '' - a site with a broken URL must not silently vanish on
    // the next write; `webvault_site_get` reports it instead.
    url: normalizeLoginUrl(input.url),
    username: asString(input.username),
    notes: asString(input.notes).slice(0, MAX_NOTES_LENGTH),
    loginHints: normalizeLoginHints(input.loginHints),
    updatedAt: asString(input.updatedAt),
  }
}

function normalizeSites(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const sites = {}
  for (const [key, value] of Object.entries(input)) {
    const name = normalizeSiteName(key)
    if (!name) continue
    sites[name] = normalizeSiteEntry(value, name)
  }
  return sites
}

function normalizeRecipeEntry(raw, site, action) {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    site,
    action,
    steps: normalizeRecipeSteps(input.steps),
    readOnly: asBoolean(input.readOnly, true),
    expect: asString(input.expect).slice(0, MAX_EXPECT_LENGTH),
    updatedAt: asString(input.updatedAt),
  }
}

function normalizeRecipes(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const recipes = {}
  for (const [siteKey, entries] of Object.entries(input)) {
    const site = normalizeSiteName(siteKey)
    if (!site || !entries || typeof entries !== 'object') continue
    const bucket = {}
    for (const [actionKey, value] of Object.entries(entries)) {
      const action = asString(actionKey)
      if (!action) continue
      bucket[action] = normalizeRecipeEntry(value, site, action)
    }
    // An empty bucket carries no information; dropping it keeps the file tidy.
    if (Object.keys(bucket).length) recipes[site] = bucket
  }
  return recipes
}

/** Turn arbitrary input into a complete, legal settings object. */
export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    version: SETTINGS_VERSION,
    defaultSite: normalizeSiteName(input.defaultSite),
    timeoutMs: clampTimeoutMs(input.timeoutMs),
    allowWritesInRecipes: asBoolean(input.allowWritesInRecipes, DEFAULT_SETTINGS.allowWritesInRecipes),
    sites: normalizeSites(input.sites),
    recipes: normalizeRecipes(input.recipes),
  }
}

/**
 * File settings win over profile config; a field the file never set falls back
 * to the profile. "Was set" is decided on the **raw** file object, never on the
 * normalised one (normalisation would turn "unset" into the built-in default,
 * which then wins over the profile and looks configured).
 */
export function mergeConfig(fileSettings, configDefaults) {
  const rawFile = fileSettings && typeof fileSettings === 'object' ? fileSettings : {}
  const rawConfig = configDefaults && typeof configDefaults === 'object' ? configDefaults : {}
  const file = normalizeSettings(rawFile)
  const fallback = normalizeSettings(rawConfig)
  const present = (key) => Object.prototype.hasOwnProperty.call(rawFile, key)
  const hasText = (key) => typeof rawFile[key] === 'string' && rawFile[key].trim() !== ''
  return {
    ...file,
    defaultSite: hasText('defaultSite') ? file.defaultSite : fallback.defaultSite,
    timeoutMs: present('timeoutMs') ? file.timeoutMs : fallback.timeoutMs,
    allowWritesInRecipes: present('allowWritesInRecipes') ? file.allowWritesInRecipes : fallback.allowWritesInRecipes,
  }
}

/** Count every recipe across every site. */
export function countRecipes(settings) {
  let total = 0
  for (const bucket of Object.values(settings?.recipes ?? {})) total += Object.keys(bucket ?? {}).length
  return total
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    // A corrupt settings file must not brick the plugin, but it must not be
    // silently overwritten either - say exactly which file to look at.
    throw new Error(`webvault: 设置文件读不出来（${file}）：${redact(error?.message ?? error)}`)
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
 * Read the settings file **without normalising it**.
 *
 * `mergeConfig` needs this: a normalised object always contains every field, so
 * "was this set in the file?" would answer yes for everything and the profile's
 * default layer would never apply.
 */
export async function readRawSettings(dshHome) {
  const raw = await readJson(settingsFile(dshHome))
  return raw && typeof raw === 'object' ? raw : {}
}

/** Field names that have exactly one legal home: the credentials service. */
const SECRET_KEY_PATTERN = /^(?:password|passwd|pwd|secret|token|credentials?)$/i

/**
 * Find every secret-shaped field name in an object.
 *
 * The walk is recursive because the tempting mistake is `{ sites: { oa: {
 * password } } }` - a top-level-only check would wave it through.
 * @param {unknown} value
 * @param {string} [where] path prefix used in the reported names
 * @returns {string[]} dotted paths such as `sites.oa.password`
 */
export function findSecretFieldNames(value, where = 'settings') {
  if (Array.isArray(value)) return value.flatMap((item) => findSecretFieldNames(item, where))
  if (!value || typeof value !== 'object') return []
  const found = []
  for (const [key, item] of Object.entries(value)) {
    const path = `${where}.${key}`
    if (SECRET_KEY_PATTERN.test(key)) found.push(path)
    else found.push(...findSecretFieldNames(item, path))
  }
  return found
}

/**
 * Refuse any patch that carries a secret-shaped field.
 * @param {unknown} value
 */
export function assertNoSecretFields(value) {
  const found = findSecretFieldNames(value)
  if (!found.length) return
  const error = new Error(
    `webvault: ${found.join('、')} 这类字段不进设置文件；密码只走凭据服务（webvault_site_set 的 password 参数）`,
  )
  error.code = 'SECRET_NOT_STORED_HERE'
  throw error
}

/**
 * Patch the settings file (merge + atomic write). A secret-shaped field is
 * refused here on purpose: it has exactly one legal home, `writeSecret()`.
 */
export async function writeSettingsFile(dshHome, patch) {
  assertNoSecretFields(patch ?? {})
  const current = (await readJson(settingsFile(dshHome))) ?? {}
  const merged = normalizeSettings({ ...current, ...(patch ?? {}) })
  await writeJsonAtomic(settingsFile(dshHome), merged)
  return merged
}

/**
 * The `credentials` service, reached as a **soft** dependency: without it the
 * plugin still lists sites and recipes and simply reports "no password".
 * Reaching it through `ctx.get` is mandatory - `ctx.credentials` throws on a
 * host that did not inject it (plugin spec 5).
 * @param {object} ctx
 */
function credentialsOf(ctx) {
  return typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
}

/** Is the host's credentials service usable at all? */
export function hasCredentials(ctx) {
  return typeof credentialsOf(ctx)?.readRecord === 'function'
}

/**
 * The one shape the host credentials store admits for an api-key record: `kind`
 * plus `key` (optionally `env`). It validates on read, so anything else makes
 * `.credentials.yaml` unreadable on the next boot. The account name is not a
 * secret and lives in settings.json instead.
 * @param {string} password
 * @returns {{ kind: 'api-key', key: string }}
 */
export function credentialRecordFor(password) {
  return { kind: 'api-key', key: password }
}

/**
 * Read the stored password for one site.
 * @returns {Promise<{ password: string, configured: boolean, unavailable: boolean, error: string }>}
 * The password is returned only to the two call sites that were asked for it;
 * every other caller uses `configured`.
 */
export async function readSecret(ctx, site) {
  const credentials = credentialsOf(ctx)
  if (typeof credentials?.readRecord !== 'function') {
    return { password: '', configured: false, unavailable: true, error: '' }
  }
  let record
  try {
    record = await credentials.readRecord(credentialKeyOf(site))
  } catch (error) {
    return { password: '', configured: false, unavailable: false, error: redact(error?.message ?? error) }
  }
  const password = typeof record?.key === 'string' ? record.key : ''
  return { password, configured: password.length > 0, unavailable: false, error: '' }
}

/**
 * Store a password. An empty value is a refusal, not a clear - clearing has its
 * own path (`webvault_site_remove`), so "I sent an empty field" cannot wipe a
 * working credential by accident.
 *
 * The value is stored **verbatim**: spaces can be part of a password; only an
 * all-whitespace value is refused.
 */
export async function writeSecret(ctx, site, password) {
  const credentials = credentialsOf(ctx)
  if (typeof credentials?.modifyRecord !== 'function') {
    throw new Error('webvault: 宿主没有 credentials 服务，无法保存密码')
  }
  const value = typeof password === 'string' ? password : ''
  if (!value.trim()) throw new Error('webvault: 密码不能为空；要删掉已存的密码请用 webvault_site_remove')
  await credentials.modifyRecord(credentialKeyOf(site), () => credentialRecordFor(value))
}

/** Delete the stored password for one site. */
export async function clearSecret(ctx, site) {
  const credentials = credentialsOf(ctx)
  if (typeof credentials?.deleteRecord !== 'function') {
    throw new Error('webvault: 宿主没有 credentials 服务，无法清除密码')
  }
  await credentials.deleteRecord(credentialKeyOf(site))
}

/**
 * The only shape settings ever take on their way out of the host: every password
 * is reported as a boolean per site, never as a value.
 */
export async function redactedView(ctx, settings) {
  const configured = {}
  for (const site of Object.keys(settings?.sites ?? {}).sort()) {
    configured[site] = (await readSecret(ctx, site)).configured === true
  }
  return {
    defaultSite: settings?.defaultSite ?? '',
    timeoutMs: settings?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    allowWritesInRecipes: settings?.allowWritesInRecipes === true,
    siteCount: Object.keys(settings?.sites ?? {}).length,
    recipeCount: countRecipes(settings),
    credentialsAvailable: hasCredentials(ctx),
    configured,
  }
}

/**
 * Is this site usable for "go log in"? Used by the tools to turn a missing piece
 * into one sentence the model can act on.
 * @param {{ url?: string, site?: string }|undefined} entry
 * @param {{ configured?: boolean, unavailable?: boolean }|undefined} record
 */
export function checkSiteConfigured(entry, record) {
  if (!entry) return { ok: false, message: '这个站点还没存过：先用 webvault_site_set 存一次' }
  if (!entry.url) {
    return { ok: false, message: `站点 ${entry.site ?? ''} 的登录地址还没配好：用 webvault_site_set 带上 url 再存一次` }
  }
  if (record?.unavailable) {
    return { ok: false, message: '宿主没有 credentials 服务，密码无法读取；先把 DSH 的凭据服务装好' }
  }
  if (!record?.configured) {
    return { ok: false, message: `站点 ${entry.site ?? ''} 还没存密码：用 webvault_site_set 带上 password 存一次（只进凭据服务）` }
  }
  return { ok: true }
}
