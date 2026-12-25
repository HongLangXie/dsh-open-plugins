/**
 * The account half of the settings page: **who you log in as**, split across the
 * two stores this plugin already has.
 *
 *   - the account name (e-mail / phone) -> `<DSH_HOME>/youdao/settings.json`,
 *     field `accountUsername` - it is not a secret and the page shows it back;
 *   - the password -> the host credentials service, one record under the fixed
 *     key `youdao/account`, in the only shape that store admits
 *     (`kind: 'api-key'` + `key`).
 *
 * Why store a password at all (the design doc used to say "no password login")?
 * Because it is **not** used as an API credential: it only ever goes into the
 * login form of the dedicated browser window the user themselves completes
 * (see `openLogin` in panel-service.js). The session that actually authorises
 * requests is still the browser cookie - this plugin never reads it.
 *
 * Rules this module keeps:
 *   1. the password is **never** returned to a caller, a log or a message - the
 *      only reader is `readAccountPassword()`, called right before autofill;
 *   2. an empty password is a refusal, never a clear (clearing has its own call,
 *      so "I submitted an empty form field" cannot wipe a working password);
 *   3. "is it set?" is always a boolean; callers report `hasPassword`.
 */
import { redact } from './redact.js'
import {
  CREDENTIAL_SCOPE, clampAccountUsername, credentialRecordFor, credentialsOf, readSettingsFile,
  writeSettingsFile,
} from './settings.js'

/** The credential key this plugin owns for the account password. */
export const ACCOUNT_CREDENTIAL_KEY = `${CREDENTIAL_SCOPE}/account`

/** The settings-file field holding the account name. */
export const ACCOUNT_USERNAME_FIELD = 'accountUsername'

/** What the page may see about the account: never the password. */
export function redactedAccount(account = {}) {
  return {
    username: typeof account.username === 'string' ? account.username : '',
    hasPassword: account.hasPassword === true,
  }
}

/**
 * Read the stored account name out of the settings file.
 * @param {string} dshHome
 * @returns {Promise<string>}
 */
export async function readAccountUsername(dshHome) {
  const settings = await readSettingsFile(dshHome)
  return clampAccountUsername(settings[ACCOUNT_USERNAME_FIELD])
}

/**
 * Store (or clear, with `''`) the account name. Non-secret, so no gate here: the
 * page's "保存账号" is the user's own action.
 * @param {string} dshHome
 * @param {unknown} username
 */
export async function saveAccountUsername(dshHome, username) {
  return writeSettingsFile(dshHome, { [ACCOUNT_USERNAME_FIELD]: clampAccountUsername(username) })
}

/**
 * Is a password stored, and which account name goes with it?
 *
 * Never throws: "the credentials service is missing" is a normal answer the page
 * has to render ("密码无处存放，这个 profile 没装凭据服务").
 *
 * @param {object} ctx cordis host context (credentials is a soft dependency)
 * @param {string} dshHome
 * @returns {Promise<{ username: string, hasPassword: boolean, unavailable: boolean, error: string }>}
 */
export async function readAccount(ctx, dshHome) {
  const username = await readAccountUsername(dshHome)
  const credentials = credentialsOf(ctx)
  if (!credentials) return { username, hasPassword: false, unavailable: true, error: '' }
  let record
  try {
    record = await credentials.readRecord(ACCOUNT_CREDENTIAL_KEY)
  } catch (error) {
    return { username, hasPassword: false, unavailable: false, error: redact(error?.message ?? error) }
  }
  const password = typeof record?.key === 'string' ? record.key : ''
  return { username, hasPassword: password.length > 0, unavailable: false, error: '' }
}

/**
 * The **only** reader of the stored password.
 *
 * It exists for one call site: `openLogin`'s autofill, where the password has to
 * travel into the login form of the user's own browser window. Nothing that
 * leaves the host (tool result, panel value, log line) may carry this string.
 *
 * @param {object} ctx
 * @returns {Promise<string>} `''` when unset or the store is missing
 */
export async function readAccountPassword(ctx) {
  const credentials = credentialsOf(ctx)
  if (!credentials) return ''
  try {
    const record = await credentials.readRecord(ACCOUNT_CREDENTIAL_KEY)
    return typeof record?.key === 'string' ? record.key : ''
  } catch {
    return ''
  }
}

/**
 * Store the password. Empty input is a refusal - use {@link clearAccountPassword}
 * to remove it, so a blank form field can never destroy a working password.
 * @param {object} ctx
 * @param {unknown} password
 */
export async function writeAccountPassword(ctx, password) {
  const credentials = credentialsOf(ctx)
  if (!credentials) throw new Error('youdao: 宿主没有 credentials 服务，密码无处存放（这个 profile 没装凭据服务）')
  const value = typeof password === 'string' ? password : ''
  // Deliberately not trimmed: leading/trailing spaces can be part of a password.
  if (!value.trim()) throw new Error('youdao: 密码是空的；要清除已保存的密码请用「清除账号」')
  await credentials.modifyRecord(ACCOUNT_CREDENTIAL_KEY, () => credentialRecordFor(value))
}

/** Delete the stored password (the account name is cleared separately). */
export async function clearAccountPassword(ctx) {
  const credentials = credentialsOf(ctx)
  if (!credentials) throw new Error('youdao: 宿主没有 credentials 服务，删不掉已保存的密码')
  await credentials.deleteRecord(ACCOUNT_CREDENTIAL_KEY)
}
