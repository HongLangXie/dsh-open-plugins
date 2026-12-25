/**
 * Host half of the settings page: the six typert invocations the client panel
 * calls.
 *
 * Contract (must match `client.js` descriptor for descriptor):
 *   status()                                               -> redacted accounts + flags
 *   saveAccount({alias,token,apiBase,login,makeDefault})   -> store a PAT under an alias
 *   removeAccount({alias})                                 -> delete the account and its PAT
 *   testAccount({alias})                                   -> GET /user for one alias
 *   toggleDefault({alias})                                 -> make one alias the default
 *   setReadOnly({readOnly,confirm})                        -> flip the read-only gate
 *
 * Answer shape follows the gateway convention: a method returns the **bare
 * value** and **throws** on failure. The gateway wraps the value into
 * `{ok:true,value}` and a throw into `{ok:false,error:{code,message}}`, and the
 * client's `unwrap()` strips exactly that one layer - building an envelope here
 * as well would put a second, un-stripped `{ok,value}` in front of the page.
 *
 * Token rule, the whole point of this page: a PAT travels **host-in -> the
 * credentials service** and nowhere else. It is never written to
 * `settings.json`, never returned, never logged, and never put back into the
 * page - `status` reports a boolean (`hasToken`), and `saveAccount` answers with
 * a message plus that same redacted view.
 */
import { rateView } from './api.js'
import { GitHubError, githubRequest } from './http.js'
import { redact } from './redact.js'
import {
  MAX_ACCOUNTS, clearSecret, mergeConfig, normalizeAlias, normalizeApiBase,
  readSecret, readSettingsFile, redactedView, resolveDshHome, writeSecret, writeSettingsFile,
} from './settings.js'

/**
 * Marker for "this error already carries the code the page should see". Without
 * it, wrapping would overwrite `invalid-alias` with the generic `save-failed`
 * and the page would lose the one detail that says what to fix.
 */
const PANEL_ERROR = Symbol('github.panelError')

/**
 * @param {string} code stable code the client shows verbatim
 * @param {string} message already human-readable, no credential
 * @returns {Error}
 */
function panelError(code, message) {
  const error = new Error(redact(message))
  error.code = code
  error[PANEL_ERROR] = true
  return error
}

/**
 * Turn any caught error into the one thing the gateway understands: a thrown
 * Error carrying a stable `code`. Messages are redacted here so no layer below
 * has to remember the rule.
 *
 * @param {string} code fallback code (`status-failed` / `save-failed` / ...)
 * @param {unknown} error
 * @returns {Error}
 */
function failure(code, error) {
  if (error && error[PANEL_ERROR] === true) return error
  const message = error instanceof GitHubError
    ? [error.message, error.hint ? `（${error.hint}）` : ''].join('')
    : redact(error?.message ?? error)
  const wrapped = new Error(message)
  wrapped.code = code
  return wrapped
}

/** Trimmed string, or '' - a form field is never `undefined`. */
function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Alias charset is the tool side's, on purpose: the alias becomes part of the
 * credentials record key (`github/<alias>`), so the page must not accept
 * anything `github_account_add` would refuse.
 */
function requireAlias(value) {
  const alias = normalizeAlias(value)
  if (!alias) {
    throw panelError(
      'invalid-alias',
      '别名不合法：1-32 位小写字母/数字/_/-，且以字母或数字开头（例如 work、personal、acme-corp）',
    )
  }
  return alias
}

/** Readable hints per failure code; they never name a credential. */
const TEST_HINTS = Object.freeze({
  'http-401': 'PAT 只看一次就存好：本页重新存一次这个账户即可（旧 token 直接覆盖）。',
  'http-403': '认证通过了，但这个 PAT 缺权限：classic 看 scope；fine-grained 至少要 Metadata 必读。',
  'http-404': 'apiBase 可能指错了地方：它要指向 API 根（https://api.github.com 或 https://主机/api/v3）。',
  'rate-limited': '等到重置时间再测，或换一个账户的 PAT。',
  timeout: 'GitHub 太慢或网络不通；确认 apiBase 能打开后再试。',
  network: '检查网络 / 代理 / apiBase；错误信息已脱敏，不含 token。',
})

/**
 * The client needs the detail of a failed test, so a failed `testAccount` is a
 * **normal return value**, not a thrown error. This maps one `GitHubError` onto
 * the sentence the page shows; the two codes users actually hit get a sentence
 * of their own instead of GitHub's opaque "Bad credentials".
 *
 * @param {unknown} error
 * @param {number} [now] injectable clock, so the "N 分钟后" arithmetic is pinnable
 */
function describeTestFailure(error, now = Date.now()) {
  const code = error instanceof GitHubError ? error.code : 'unknown'
  const resetAt = error instanceof GitHubError ? error.resetAt ?? null : null
  const resetMs = resetAt === null ? NaN : Date.parse(resetAt)
  const minutes = Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - now) / 60_000)) : null

  if (code === 'http-401') {
    return {
      code,
      resetAt,
      minutesUntilReset: null,
      message: '令牌不对：GitHub 拒绝了这次认证（HTTP 401）。这个账户的 PAT 无效、已过期或被撤销——在本页重新存一次。',
      hint: TEST_HINTS['http-401'],
    }
  }
  if (code === 'rate-limited') {
    const when = minutes === null
      ? 'GitHub 没有给出重置时间（次要限流通常是几十秒到几分钟）'
      : minutes <= 0
        ? '重置时间已到，可以直接重试'
        : `约 ${minutes} 分钟后重置（${resetAt}）`
    return {
      code,
      resetAt,
      minutesUntilReset: minutes,
      message: `被限流：这个 PAT 的调用额度用完了（HTTP 403，剩余额度 0）。${when}。`,
      hint: TEST_HINTS['rate-limited'],
    }
  }
  return {
    code,
    resetAt,
    minutesUntilReset: minutes,
    message: error instanceof GitHubError ? error.message : redact(error?.message ?? error),
    hint: error instanceof GitHubError ? (error.hint ?? TEST_HINTS[code] ?? null) : null,
  }
}

/**
 * @param {object} deps
 * @param {object} deps.ctx cordis host context (credentials is a soft dependency)
 * @param {string} [deps.dshHome] injectable for tests; resolved from env otherwise
 * @param {object} [deps.configDefaults] profile config, used as the default layer
 * @param {typeof fetch} [deps.fetchImpl] injected in tests
 */
export function createPanelService(deps = {}) {
  const ctx = deps.ctx
  const configDefaults = deps.configDefaults
  const fetchImpl = deps.fetchImpl
  const dshHome = deps.dshHome ?? resolveDshHome()

  async function settingsNow() {
    return mergeConfig(await readSettingsFile(dshHome), configDefaults)
  }

  /** Is the host credentials service present? Reported, never thrown about. */
  function credentialsAvailable() {
    try {
      return Boolean(typeof ctx?.get === 'function' && ctx.get('credentials'))
    } catch {
      return false
    }
  }

  async function status() {
    try {
      const settings = await settingsNow()
      const view = await redactedView(ctx, settings)
      return {
        accounts: view.accounts.map((account) => ({
          alias: account.alias,
          login: account.login,
          apiBase: account.apiBase,
          isDefault: account.isDefault === true,
          hasToken: account.tokenConfigured === true,
        })),
        defaultAccount: view.defaultAccount,
        readOnly: view.readOnly,
        timeoutMs: view.timeoutMs,
        maxAccounts: view.maxAccounts ?? MAX_ACCOUNTS,
        credentialsAvailable: credentialsAvailable(),
      }
    } catch (error) {
      throw failure('status-failed', error)
    }
  }

  /**
   * Store one PAT and its non-secret account fields.
   *
   * An empty token is **refused**, even when a token is already stored: this is
   * the same rule as the tool side (`writeSecret` refuses an empty value), and a
   * blank form field must never silently stand for "keep the old credential" -
   * the user cannot tell those two apart from the page. Clearing a credential
   * has its own method (`removeAccount`).
   */
  async function saveAccount(args) {
    try {
      const alias = requireAlias(args?.alias)
      const token = text(args?.token)
      if (!token) {
        throw panelError(
          'invalid-token',
          'PAT 不能为空：粘贴一次 ghp_… 或 github_pat_…（只写进凭据服务，界面不回显）',
        )
      }
      const current = await settingsNow()
      const existing = current.accounts.find((account) => account.alias === alias)
      const providedBase = text(args?.apiBase)
      const apiBase = providedBase ? normalizeApiBase(providedBase) : (existing?.apiBase || normalizeApiBase(''))
      if (!apiBase) {
        throw panelError(
          'invalid-api-base',
          'apiBase 必须是 http(s) 地址，例如 https://api.github.com 或 https://ghe.example.com/api/v3',
        )
      }
      const login = text(args?.login) || existing?.login || ''
      const kept = current.accounts.filter((account) => account.alias !== alias)
      if (kept.length >= MAX_ACCOUNTS) {
        throw panelError('alias-limit', `最多存 ${MAX_ACCOUNTS} 个账户：先删掉一个再存新的`)
      }
      // Credential first (same order as the tool): a settings entry without a
      // token is loud and recoverable, a token with no entry is invisible.
      await writeSecret(ctx, alias, token)
      await writeSettingsFile(dshHome, {
        accounts: [...kept, { alias, login, apiBase }],
        defaultAccount: args?.makeDefault === true ? alias : current.defaultAccount,
      })
      return {
        message: `已保存账户 ${alias}（PAT 只进凭据服务，不回显）`,
        view: await status(),
      }
    } catch (error) {
      throw failure('save-failed', error)
    }
  }

  async function removeAccount(args) {
    try {
      const alias = requireAlias(args?.alias)
      const current = await settingsNow()
      if (!current.accounts.some((account) => account.alias === alias)) {
        const known = current.accounts.map((account) => account.alias).join('、') || '（空）'
        throw panelError('unknown-alias', `没有别名为 ${alias} 的账户（已存：${known}）`)
      }
      // Credential first: a leftover token must not outlive the entry that
      // documents it (same rule as `github_account_remove`).
      await clearSecret(ctx, alias)
      await writeSettingsFile(dshHome, {
        accounts: current.accounts.filter((account) => account.alias !== alias),
        defaultAccount: current.defaultAccount === alias ? '' : current.defaultAccount,
      })
      return { message: `已删除账户 ${alias}（连同它的 PAT）`, view: await status() }
    } catch (error) {
      throw failure('remove-failed', error)
    }
  }

  /**
   * "测试" - `GET /user` with this account's PAT: whose token is it, and how
   * much quota is left. A failure (401 / rate limit / network) is a normal
   * `{ok:false}` return: the page needs the sentence, not an exception.
   *
   * Argument errors (bad alias, unknown alias) still throw: they are page bugs,
   * and silently answering "test failed" would hide them.
   */
  async function testAccount(args) {
    const started = Date.now()
    const alias = requireAlias(args?.alias)

    let settings
    let account
    try {
      settings = await settingsNow()
      const found = settings.accounts.find((item) => item.alias === alias)
      if (!found) {
        const known = settings.accounts.map((item) => item.alias).join('、') || '（空）'
        throw panelError('unknown-alias', `没有别名为 ${alias} 的账户（已存：${known}）`)
      }
      account = found
    } catch (error) {
      throw failure('test-failed', error)
    }

    const record = await readSecret(ctx, alias)
    if (!account.apiBase) {
      return {
        ok: false, stage: 'config', alias, code: 'unconfigured',
        message: `账户 ${alias} 没有可用的 apiBase（https://api.github.com 或 https://主机/api/v3）`,
        hint: null, resetAt: null, minutesUntilReset: null, elapsedMs: Date.now() - started,
      }
    }
    if (record.configured !== true) {
      return {
        ok: false, stage: 'config', alias, code: 'unconfigured',
        message: record.unavailable
          ? `宿主没有 credentials 服务，读不到账户 ${alias} 的 PAT`
          : `账户 ${alias} 还没存 PAT：在下面填一次再点「保存并测试」`,
        hint: null, resetAt: null, minutesUntilReset: null, elapsedMs: Date.now() - started,
      }
    }

    try {
      const { data, rate } = await githubRequest({
        apiBase: account.apiBase,
        token: record.secret,
        path: '/user',
        timeoutMs: settings.timeoutMs,
        fetchImpl,
        what: `用账户 ${alias} 的 PAT 测试登录（GET /user）`,
      })
      return {
        ok: true,
        stage: 'done',
        alias,
        apiBase: account.apiBase,
        login: typeof data?.login === 'string' ? data.login : null,
        name: typeof data?.name === 'string' ? data.name : null,
        publicRepos: typeof data?.public_repos === 'number' ? data.public_repos : null,
        htmlUrl: typeof data?.html_url === 'string' ? data.html_url : null,
        rate: rateView(rate),
        elapsedMs: Date.now() - started,
      }
    } catch (error) {
      return {
        ok: false, stage: 'request', alias,
        ...describeTestFailure(error),
        elapsedMs: Date.now() - started,
      }
    }
  }

  async function toggleDefault(args) {
    try {
      const alias = requireAlias(args?.alias)
      const current = await settingsNow()
      if (!current.accounts.some((account) => account.alias === alias)) {
        const known = current.accounts.map((account) => account.alias).join('、') || '（空）'
        throw panelError('unknown-alias', `没有别名为 ${alias} 的账户（已存：${known}）`)
      }
      await writeSettingsFile(dshHome, { defaultAccount: alias })
      return { message: `默认账户已设为 ${alias}`, view: await status() }
    } catch (error) {
      throw failure('toggle-failed', error)
    }
  }

  /**
   * Turning read-only **off** opens the write gate, so it needs a second
   * confirmation (the page's "再点确认"). Turning it back **on** only removes a
   * capability and needs none.
   */
  async function setReadOnly(args) {
    try {
      if (typeof args?.readOnly !== 'boolean') {
        throw panelError('invalid-argument', 'readOnly 必须是 true 或 false')
      }
      if (args.readOnly === false && args?.confirm !== true) {
        throw panelError(
          'confirm-required',
          '关掉只读等于打开写权限：写操作每次仍要各自的 confirm: true。请再点一次确认（confirm: true）。',
        )
      }
      await writeSettingsFile(dshHome, { readOnly: args.readOnly })
      return {
        message: args.readOnly
          ? '已切回只读：write 工具一律拒绝'
          : '已关闭只读：write 工具仍需每次调用带 confirm: true',
        view: await status(),
      }
    } catch (error) {
      throw failure('readonly-failed', error)
    }
  }

  return { status, saveAccount, removeAccount, testAccount, toggleDefault, setReadOnly }
}

/** Invocation names, in wire order. */
export const PANEL_METHODS = Object.freeze([
  'status', 'saveAccount', 'removeAccount', 'testAccount', 'toggleDefault', 'setReadOnly',
])

/** Parameter names per method - the one place to keep both halves honest. */
export const PANEL_PARAMETERS = Object.freeze({
  status: [],
  saveAccount: ['alias', 'token', 'apiBase', 'login', 'makeDefault'],
  removeAccount: ['alias'],
  testAccount: ['alias'],
  toggleDefault: ['alias'],
  setReadOnly: ['readOnly', 'confirm'],
})
