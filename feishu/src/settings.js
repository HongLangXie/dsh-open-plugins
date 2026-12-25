/**
 * Settings store for the feishu plugin - zero dependencies, `node:` builtins only.
 *
 * Two files live under `<DSH_HOME>/feishu/`:
 *   - `settings.json` - non-secret configuration (this module);
 *   - `session.json`  - the OAuth session, which DOES hold tokens. Its reader and
 *     writer live in `auth.js`, which is the only module that touches it.
 *
 * `settings.json` is deliberately secret-free. The app secret has exactly one legal
 * home - the host's credentials service, key `APP_SECRET_CREDENTIAL_KEY` below - so
 * `writeSettings()` refuses any patch key that looks like a secret.
 *
 * Only non-secret settings travel through a file, and only fields with a name in
 * `SETTING_FIELDS` may be written. A settings file that is missing, unreadable or
 * corrupt must never brick the plugin: `readSettings()` falls back to the defaults
 * and reports why on the returned object instead of throwing.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** Work dir name under DSH_HOME; equals the plugin directory name. */
export const WORK_DIR_NAME = 'feishu'

/**
 * Recommended credentials-service key for the app secret, in the record shape the
 * host store admits for an api-key: `{ kind: 'api-key', key: <secret> }`.
 *
 * The app secret is read by the caller (the plugin's tool layer) and passed to
 * `auth.js` per call; it is never written to `<DSH_HOME>/feishu/settings.json`.
 *
 * Both segments must be lowercase kebab-case: the host store rejects a document
 * whose record key falls outside `/^[a-z][a-z0-9-]*$/` per segment, and that
 * rejection happens while the `credentials` service boots - one bad key stops
 * the whole profile from starting. `appSecret` was such a key once; the
 * hyphenated spelling is the only shape this may ever have.
 */
export const APP_SECRET_CREDENTIAL_KEY = 'feishu/app-secret'

/**
 * User-identity scopes measured to work against the v2 endpoints. `offline_access`
 * is what makes a refresh_token come back at all - without it every refresh ends in
 * `code 20064` and the user has to authorise again.
 */
export const DEFAULT_SCOPES = Object.freeze([
  'drive:drive',
  'drive:drive:readonly',
  'docx:document',
  'docx:document:readonly',
  'docs:doc:readonly',
  'drive:file:readonly',
  'drive:export:readonly',
  'wiki:wiki',
  'wiki:wiki:readonly',
  'offline_access',
])

/** Bounds used when a stored value is out of range. */
export const DEFAULT_REDIRECT_PORT = 8765
export const DEFAULT_SEARCH_COUNT = 20
export const MAX_SEARCH_COUNT = 200
export const MIN_REQUEST_INTERVAL_MS = 300
export const MAX_REQUEST_INTERVAL_MS = 600_000

export const DEFAULTS = Object.freeze({
  appId: '',
  redirectPort: DEFAULT_REDIRECT_PORT,
  targetFolderToken: '',
  scopes: DEFAULT_SCOPES,
  searchCount: DEFAULT_SEARCH_COUNT,
  requestIntervalMs: MIN_REQUEST_INTERVAL_MS,
  cacheTtlMinutes: 30,
  backupVersions: 3,
  backupRetentionDays: 7,
  versionSweepHours: 168,
  localSyncMinutes: 10,
})

/**
 * The only keys `writeSettings()` accepts; everything else is refused, so a typo in
 * a caller cannot quietly create a field nobody reads.
 */
export const SETTING_FIELDS = Object.freeze([
  'appId',
  'redirectPort',
  'targetFolderToken',
  'scopes',
  'searchCount',
  'requestIntervalMs',
  'cacheTtlMinutes',
  'backupVersions',
  'backupRetentionDays',
  'versionSweepHours',
  'localSyncMinutes',
])

/**
 * A key that looks like a secret is refused *as a secret*, before the whitelist is
 * consulted, so the caller is told "this is a secret" rather than "unknown field".
 *
 * Note the tension: `targetFolderToken` contains "Token" and is still writable,
 * because the whitelist wins. The field keeps the name the Feishu API uses instead
 * of being renamed to satisfy a substring check.
 */
const SECRET_KEY_PATTERN = /(secret|token|password)/i

/**
 * Resolve DSH_HOME the way the host does: `DSH_HOME` wins, otherwise
 * `<USERPROFILE || homedir()>/.dsh`. `env` is injectable so tests never have to
 * mutate the real process environment.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveDshHome(env = process.env) {
  const override = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (override) return path.resolve(override)
  const profile = typeof env?.USERPROFILE === 'string' ? env.USERPROFILE.trim() : ''
  return path.join(profile || homedir(), '.dsh')
}

/** `<DSH_HOME>/feishu` */
export function pluginDir(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME)
}

/** `<DSH_HOME>/feishu/settings.json` */
export function settingsPath(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME, 'settings.json')
}

/** `<DSH_HOME>/feishu/session.json` */
export function sessionPath(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME, 'session.json')
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback
}

/**
 * A whole number inside a range, else the fallback. `redirectPort: 0` must not mean
 * "any port" and a `requestIntervalMs` of 10 must not mean "hammer the API".
 */
function asInteger(value, { min, max, fallback }) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  const rounded = Math.round(number)
  if (rounded < min || rounded > max) return fallback
  return rounded
}

/**
 * Scopes as an ordered, de-duplicated list. Accepts an array or a whitespace/comma
 * separated string; an empty or unusable value falls back to the default list.
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeScopes(value) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string' ? value.split(/[\s,]+/) : []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const scope = item.trim()
    if (!scope) continue
    seen.add(scope)
  }
  return seen.size ? [...seen] : [...DEFAULT_SCOPES]
}

/** Turn arbitrary input into a complete, legal settings object (no `_warning`). */
export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    appId: asString(input.appId),
    redirectPort: asInteger(input.redirectPort, {
      min: 1, max: 65535, fallback: DEFAULT_REDIRECT_PORT,
    }),
    targetFolderToken: asString(input.targetFolderToken),
    scopes: normalizeScopes(input.scopes),
    searchCount: asInteger(input.searchCount, {
      min: 1, max: MAX_SEARCH_COUNT, fallback: DEFAULT_SEARCH_COUNT,
    }),
    requestIntervalMs: asInteger(input.requestIntervalMs, {
      min: MIN_REQUEST_INTERVAL_MS, max: MAX_REQUEST_INTERVAL_MS, fallback: MIN_REQUEST_INTERVAL_MS,
    }),
    // The panel's local cache TTL: 1 minute .. 7 days (see src/cache.js).
    cacheTtlMinutes: asInteger(input.cacheTtlMinutes, {
      min: 1, max: 7 * 24 * 60, fallback: DEFAULTS.cacheTtlMinutes,
    }),
    // Overwrite keeps this many 旧版 copies next to the note (0 = no snapshot).
    backupVersions: asInteger(input.backupVersions, { min: 0, max: 20, fallback: DEFAULTS.backupVersions }),
    // 旧版快照的存活天数（0 = 不按时间清，只受份数限制）
    backupRetentionDays: asInteger(input.backupRetentionDays, { min: 0, max: 365, fallback: DEFAULTS.backupRetentionDays }),
    // 后台清理间隔（小时，0 = 不自动清；默认 6）
    versionSweepHours: asInteger(input.versionSweepHours, { min: 0, max: 720, fallback: DEFAULTS.versionSweepHours }),
    // 云端 → 本地镜像的拉取间隔（分钟，0 = 只手动同步）
    localSyncMinutes: asInteger(input.localSyncMinutes, { min: 0, max: 720, fallback: DEFAULTS.localSyncMinutes }),
  }
}

/**
 * Shared atomic JSON writer: temp file in the same directory, then `rename()` over
 * the target. Exported so the session store persists bytes with the exact same
 * discipline instead of growing a second, subtly different implementation.
 *
 * On Windows `rename()` replaces an existing file, so a reader never sees a
 * half-written settings/session file. A failed rename removes the temp file.
 * @param {string} file
 * @param {unknown} value
 */
let tmpCounter = 0
export async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  tmpCounter += 1
  const tmp = `${file}.${process.pid}.${tmpCounter}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** The raw file object, or `{}` when it is missing, unreadable or not an object. */
async function readRawObject(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Read the settings file, merged over the defaults.
 *
 * Never throws: a missing file, a JSON syntax error or a non-object document each
 * fall back to the defaults, and the returned object carries a `_warning` string
 * saying what was wrong. The bad file is left on disk untouched so it can be
 * inspected (and repaired) rather than silently rewritten.
 * @param {string} dshHome
 */
export async function readSettings(dshHome) {
  const file = settingsPath(dshHome)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return normalizeSettings({})
    return {
      ...normalizeSettings({}),
      _warning: `读取设置文件失败（${file}）：${error?.code ?? 'unknown'} —— 已按默认值运行`,
    }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return {
      ...normalizeSettings({}),
      _warning: `设置文件不是合法 JSON（${file}）：${error?.message ?? 'parse error'} —— 已按默认值运行`,
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ...normalizeSettings({}),
      _warning: `设置文件的内容不是对象（${file}）—— 已按默认值运行`,
    }
  }
  return normalizeSettings(parsed)
}

/**
 * Patch the settings file: validate the keys, merge over what is on disk, normalise,
 * then atomic write. Returns the stored settings.
 *
 * A secret is refused here on purpose - it has exactly one legal home, the host
 * credentials service (see `APP_SECRET_CREDENTIAL_KEY`). When the existing file is
 * corrupt the merge starts from `{}`, which repairs it.
 * @param {string} dshHome
 * @param {Record<string, unknown>} patch
 */
export async function writeSettings(dshHome, patch) {
  const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  for (const key of Object.keys(input)) {
    if (SETTING_FIELDS.includes(key)) continue
    if (SECRET_KEY_PATTERN.test(key)) {
      const error = new Error(
        `飞书：${key} 是秘密，不进设置文件（appSecret 只进宿主凭据服务，键 ${APP_SECRET_CREDENTIAL_KEY}）`,
      )
      error.code = 'SECRET_NOT_STORED_HERE'
      throw error
    }
    const error = new Error(
      `飞书：${key} 不是可写字段（只接受 ${SETTING_FIELDS.join(' / ')}）`,
    )
    error.code = 'UNKNOWN_FIELD'
    throw error
  }
  const file = settingsPath(dshHome)
  const current = await readRawObject(file)
  const merged = normalizeSettings({ ...current, ...input })
  await writeJsonAtomic(file, merged)
  return merged
}