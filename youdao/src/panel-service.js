/**
 * Host half of the **有道云笔记** settings page.
 *
 * Six methods, all reached through `src/bridge.js` (loopback HTTP to the local
 * browser-control bridge) and `src/settings.js` (settings file + credentials
 * service). The client half is `plugins/youdao/client.js`; the contract test
 * compares both descriptor lists field by field.
 *
 * Answer shape follows the gateway convention: a method returns the **bare
 * value** and **throws** on failure, carrying a stable `code`. The gateway wraps
 * a value into `{ok:true,value}` and a throw into `{ok:false,error:{code,message}}`,
 * and the client's `unwrap()` strips exactly that layer - so building an
 * envelope here as well would put a second, un-stripped `{ok,value}` in front of
 * the form.
 *
 * Two shapes are deliberately *data, not exceptions*: a bridge that is not up
 * (`status`) and a login that has not happened yet (`checkLogin` / `openLogin`
 * returning `ok:false`). "Not logged in" is an answer to a question the page is
 * asking; throwing it would turn the page red for a normal state.
 *
 * The password never leaves this file as a value: `status` reports `hasPassword`,
 * `saveAccount` reports `hasPassword`, `openLogin` uses it only to type into the
 * user's own login form, and no message this file builds quotes it.
 */
import { spawn as spawnProcess } from 'node:child_process'
import { existsSync } from 'node:fs'

import {
  readAccount, readAccountPassword, redactedAccount, saveAccountUsername, clearAccountPassword,
  writeAccountPassword,
} from './account.js'
import { BridgeError, bridgeCommand, bridgeStatus, extensionOfflineMessage } from './bridge.js'
import { launchEdge, waitForBridge } from './edge.js'
import { autofillBody, loginProbeBody, panelExpression } from './panel-scripts.js'
import { redact } from './redact.js'
import { SESSION_PAGE_URL } from './session.js'
import { credentialsAvailable, loadSettings, normalizeBridgeToken, resolveDshHome } from './settings.js'

/** How long one "is the bridge up?" probe may take. */
const STATUS_TIMEOUT_MS = 5_000

/** Navigating the dedicated window; it reloads the page, so give it room. */
const NAV_TIMEOUT_MS = 30_000

/** One `eval` through the bridge (the page's own request has its own deadline). */
const EVAL_TIMEOUT_MS = 20_000

/** Best-effort navigation used by `checkLogin`: short, and never fatal. */
const CHECK_NAV_TIMEOUT_MS = 10_000

/** Turn any caught error into what the gateway understands: an Error with `code`. */
function failure(code, error) {
  const message = redact(error?.message ?? error)
  const wrapped = new Error(message)
  wrapped.code = code
  return wrapped
}

function textOf(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

/** "桥没连上" said in a way the user can act on. */
export function bridgeHint() {
  return '浏览器控制没连上时按这三步查：① 设置 → 插件里确认浏览器控制已启用（桥端口默认 9777）；'
    + '② 扩展要装在**用来打开 note.youdao.com 的那个浏览器**里；③ 换过端口就在 youdao_configure 里同步 bridgePort。'
}

/**
 * @param {object} deps
 * @param {object} deps.ctx cordis host context (credentials is a soft dependency)
 * @param {string} [deps.dshHome] injectable for tests; resolved from env otherwise
 * @param {object} [deps.config] profile config, used as the default layer
 * @param {typeof fetch} [deps.fetchImpl] injected in tests
 * @param {Function} [deps.spawnImpl] child_process.spawn replacement, injected in tests
 * @param {(file: string) => boolean} [deps.existsImpl] fs.existsSync replacement
 * @param {string} [deps.platform] `process.platform` replacement
 * @param {(ms: number) => Promise<unknown>} [deps.sleep] injected in tests
 * @param {() => number} [deps.now] injected clock for the bridge poll
 */
export function createPanelService(deps = {}) {
  const ctx = deps.ctx
  const config = deps.config
  const dshHome = deps.dshHome ?? resolveDshHome()
  const fetchImpl = deps.fetchImpl
  const spawnImpl = deps.spawnImpl ?? spawnProcess
  const existsImpl = deps.existsImpl ?? existsSync
  const platform = deps.platform ?? process.platform
  const now = deps.now ?? (() => Date.now())

  /**
   * Last login answer. `status` reports this instead of probing on every render:
   * an `eval` in the browser costs seconds, and the page polls `status` after
   * every click.
   */
  const state = { login: { loggedIn: false, username: '', checkedAt: '' } }

  function settingsNow() {
    return loadSettings(dshHome, config)
  }

  function bridgeOptions(settings) {
    return {
      port: settings.bridgePort,
      token: normalizeBridgeToken(settings.bridgeToken),
      fetchImpl,
    }
  }

  /** Ask the bridge; never throws, "not running" is a normal answer. */
  function probeBridge(settings) {
    return bridgeStatus({ port: settings.bridgePort, fetchImpl, timeoutMs: STATUS_TIMEOUT_MS })
  }

  function markLogin(next) {
    state.login = {
      loggedIn: next.loggedIn === true,
      username: textOf(next.username),
      checkedAt: new Date(now()).toISOString(),
    }
  }

  /** Run a body in the user's browser through the bridge and return its JSON. */
  async function evalInPage(settings, body) {
    const options = bridgeOptions(settings)
    const result = await bridgeCommand({
      ...options,
      command: 'eval',
      params: { expression: panelExpression(body) },
      timeoutMs: EVAL_TIMEOUT_MS,
    })
    const value = result?.value
    if (value === undefined) return { ok: false, error: '页面脚本没给出结果（返回 value 是空的）' }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: '页面脚本返回的不是 JSON 对象' }
    }
    return value
  }

  /** Navigate the dedicated window; failure is reported, never thrown away. */
  async function navigate(settings, timeoutMs) {
    const options = bridgeOptions(settings)
    await bridgeCommand({
      ...options,
      command: 'nav',
      params: { url: SESSION_PAGE_URL },
      timeoutMs,
    })
  }

  // ------------------------------------------------------------------ methods

  /**
   * `status()`: bridge reachability, last known login answer, and what is stored
   * about the account. Never returns a password or a cookie.
   */
  async function status() {
    try {
      const settings = await settingsNow()
      const account = await readAccount(ctx, dshHome)
      const enabled = settings.bridgeEnabled !== false
      let bridge = { reachable: false, port: settings.bridgePort, extensionConnected: false }
      if (enabled) {
        const info = await probeBridge(settings)
        bridge = {
          reachable: info.reachable === true,
          port: info.port,
          extensionConnected: info.extensionConnected === true,
        }
      }
      return {
        bridge,
        login: { ...state.login },
        account: redactedAccount(account),
        settings: { bridgeEnabled: enabled },
      }
    } catch (error) {
      throw failure('status-failed', error)
    }
  }

  /**
   * `saveAccount({username, password})`.
   *
   * The name goes to `settings.json`; the password to the credentials service.
   * An **empty password means "leave the stored one alone"** - clearing is a
   * separate, explicit action (`clearAccount`), so a blank form field can never
   * wipe a working password.
   */
  async function saveAccount(args) {
    try {
      const input = args && typeof args === 'object' ? args : {}
      const before = await readAccount(ctx, dshHome)
      const username = typeof input.username === 'string' ? input.username.trim() : undefined
      if (username !== undefined && username !== before.username) await saveAccountUsername(dshHome, username)
      const password = typeof input.password === 'string' ? input.password : ''
      const wantsPassword = password.trim().length > 0
      // Written after the name, so a refused credential store never leaves a
      // half-applied "new account name + old password" without saying so.
      if (wantsPassword) await writeAccountPassword(ctx, password)
      const after = await readAccount(ctx, dshHome)
      const account = redactedAccount(after)
      let message
      if (wantsPassword) message = '账号已保存，密码已存进凭据服务（界面不回显）'
      else if (account.hasPassword) message = '账号已保存；这次没填新密码，原来保存的密码保持不变'
      else message = '账号已保存；密码还没保存——在密码框里填一次，再点「保存账号」'
      return { message, account }
    } catch (error) {
      throw failure('account-failed', error)
    }
  }

  /**
   * `clearAccount()`: remove the name from settings and the password from the
   * credentials service. Reported, not thrown, when the profile has no
   * credentials service (the name is still cleared).
   */
  async function clearAccount() {
    try {
      const before = await readAccount(ctx, dshHome)
      await saveAccountUsername(dshHome, '')
      let note = ''
      if (before.hasPassword) {
        if (credentialsAvailable(ctx)) await clearAccountPassword(ctx)
        else note = '（宿主没有 credentials 服务，密码那一条删不掉）'
      }
      return {
        message: before.hasPassword || before.username ? `已清除账号与密码${note}` : '本来就没存账号/密码',
        account: { username: '', hasPassword: false },
      }
    } catch (error) {
      throw failure('account-failed', error)
    }
  }

  /**
   * `openLogin()`: the main button.
   *
   *  1. probe the bridge;
   *  2. if there is no usable window (bridge down, **or** the bridge is up but no
   *     extension attached), start Edge (fixed profile + our extension) and poll;
   *  3. navigate the window to note.youdao.com;
   *  4. if an account + password are stored, **type them in** (best effort, never
   *     click the login button - the captcha/QR step is the user's);
   *  5. answer with one sentence for the user.
   *
   * The "bridge up, extension not attached" case is not hypothetical: it is the
   * normal state after a restart (the bridge is a host service, the extension
   * lives in a browser), and it is exactly when a window needs opening. Waiting
   * only for `!reachable` would leave the button doing nothing in the most
   * common situation.
   *
   * `ok:false` is a normal answer ("the window is open but the bridge is not
   * attached yet"), so the page can show the hint instead of a stack trace.
   */
  async function openLogin() {
    try {
      const settings = await settingsNow()
      const url = SESSION_PAGE_URL
      let info = await probeBridge(settings)
      let launch = null
      const needsWindow = !(info.reachable === true && info.extensionConnected === true)
      if (needsWindow) {
        launch = launchEdge({ dshHome, spawn: spawnImpl, exists: existsImpl, platform })
        if (launch.launched) {
          const poll = await waitForBridge({ port: settings.bridgePort, fetchImpl, now, sleep: deps.sleep })
          info = poll.status
        }
      }
      const extensionConnected = info.extensionConnected === true
      const bridgeReady = info.reachable === true && extensionConnected
      if (!bridgeReady) {
        const launched = launch?.launched === true
        const why = info.reachable === true ? '扩展还没接上桥' : '桥还没连上'
        const message = launched
          ? `已经为你打开一个装了浏览器控制扩展的 Edge 窗口，但${why}（扩展可能没启用）。`
            + '请在窗口里打开 note.youdao.com 登录，并请完成验证（验证码/扫码）；完成后点「检测登录」。'
          : `浏览器控制没就绪（${why}，端口 ${settings.bridgePort}），也没能自动打开 Edge：${launch?.error || info.error || '未知原因'}。`
            + '请手动打开一个装了浏览器控制扩展的浏览器，登录 note.youdao.com，并请完成验证（验证码/扫码）；完成后点「检测登录」。'
        return {
          ok: false, url, bridgeReady: false, autofilled: false, launched,
          extensionConnected, message, hint: bridgeHint(),
        }
      }

      try {
        await navigate(settings, NAV_TIMEOUT_MS)
      } catch (error) {
        return {
          ok: false, url, bridgeReady: true, autofilled: false, launched: launch?.launched === true,
          extensionConnected, message: `窗口连上了，但打开 ${url} 失败：${textOf(error?.message ?? error)}`,
          hint: bridgeHint(),
        }
      }

      let autofilled = false
      const account = await readAccount(ctx, dshHome)
      if (account.username && account.hasPassword) {
        const password = await readAccountPassword(ctx)
        if (password) {
          try {
            const filled = await evalInPage(settings, autofillBody(account.username, password))
            autofilled = filled.autofilled === true
          } catch {
            // Autofill is a convenience: a page whose form does not match any
            // candidate simply leaves the user typing it, which is what they
            // would have done anyway. Never fail the button over it.
            autofilled = false
          }
        }
      }

      const message = autofilled
        ? '窗口已打开，账号密码已自动填好。请完成验证（验证码/扫码）——这一步只能你自己做；完成后点「检测登录」。'
        : '窗口已打开。请登录并完成验证（验证码/扫码）——这一步只能你自己做；完成后点「检测登录」。'
      return {
        ok: true, url, bridgeReady: true, autofilled,
        launched: launch?.launched === true, extensionConnected, message, hint: '',
      }
    } catch (error) {
      throw failure('open-failed', error)
    }
  }

  /**
   * `checkLogin()`: ask the logged-in tab who it is.
   *
   * Reports booleans and names only - `loggedIn` / `username` / `rootId` - never
   * the session cookie (the probe reads it in-page just to sign one request).
   * A closed bridge or a stale page is an answer with `error`, not a throw.
   */
  async function checkLogin() {
    try {
      const settings = await settingsNow()
      if (settings.bridgeEnabled === false) {
        const result = { loggedIn: false, username: '', rootId: '', error: '浏览器会话模式已关闭（bridgeEnabled=false）；要打开请用 youdao_configure' }
        markLogin(result)
        return result
      }
      const info = await probeBridge(settings)
      if (!info.reachable) {
        const result = { loggedIn: false, username: '', rootId: '', error: info.error || `连不上浏览器控制桥（端口 ${settings.bridgePort}）` }
        markLogin(result)
        return result
      }
      if (info.extensionConnected !== true) {
        const result = { loggedIn: false, username: '', rootId: '', error: extensionOfflineMessage() }
        markLogin(result)
        return result
      }
      // Best effort: bring the window back to the page first, so "the extension
      // is attached to some other tab" cannot read as "not logged in". A failed
      // navigation is not fatal - the eval below still tries the current tab.
      try {
        await navigate(settings, CHECK_NAV_TIMEOUT_MS)
      } catch {
        // Ignored on purpose; see above.
      }
      const value = await evalInPage(settings, loginProbeBody())
      const result = {
        loggedIn: value.loggedIn === true,
        username: textOf(value.username) || state.login.username,
        rootId: textOf(value.rootId),
        error: textOf(value.error),
      }
      markLogin(result)
      return result
    } catch (error) {
      if (error instanceof BridgeError) {
        const result = { loggedIn: false, username: '', rootId: '', error: `桥执行失败：${error.message}` }
        markLogin(result)
        return result
      }
      throw failure('login-failed', error)
    }
  }

  /** `restartBridgeHint()`: one actionable paragraph, no network, no state. */
  async function restartBridgeHint() {
    return { message: bridgeHint() }
  }

  return { status, saveAccount, clearAccount, openLogin, checkLogin, restartBridgeHint }
}

/** Invocation names, in wire order. Must match client.js one for one. */
export const PANEL_METHODS = Object.freeze([
  'status', 'saveAccount', 'clearAccount', 'openLogin', 'checkLogin', 'restartBridgeHint',
])

/** Parameter names per method - the one place to keep both halves honest. */
export const PANEL_PARAMETERS = Object.freeze({
  status: [],
  saveAccount: ['username', 'password'],
  clearAccount: [],
  openLogin: [],
  checkLogin: [],
  restartBridgeHint: [],
})
