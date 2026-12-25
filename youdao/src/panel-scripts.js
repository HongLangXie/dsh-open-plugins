/**
 * The two scripts the settings page runs **inside the user's browser**, plus the
 * one place that turns script source into the bridge's `eval` expression.
 *
 *   loginProbeBody()          - "is this tab logged in?" (root id + login name)
 *   autofillBody(user, pass)  - type the saved account into the login form
 *
 * Both run on `note.youdao.com` and reuse the shared in-page helpers from
 * session-scripts.js (the same `cstk` lookup and `resolveOne`), so the panel and
 * the tools cannot drift apart.
 *
 * Hard rules (pinned by test/panel-service.test.mjs):
 *   1. **no cookie value is ever returned** - the probe reports `loggedIn`,
 *      `rootId` and the login name, nothing else, and no message it can produce
 *      names the session cookie;
 *   2. the autofill **types, never clicks**: on that page the "登录" button does
 *      nothing useful before the captcha is solved, and clicking it would submit
 *      a half-filled form the user did not ask to submit;
 *   3. every caller value enters through `literal()` (JSON.stringify) - same
 *      injection rule as every other script in this plugin. The password is a
 *      caller value like any other: it reaches the page, never a log.
 */
import { literal, wrap } from './session-scripts.js'

/**
 * Turn a body (built from {@link PREAMBLE} + one of the functions below) into the
 * expression the bridge's `eval` command expects.
 *
 * The shape matches `tools-session.js`: `browser_evaluate` bodies start with
 * `return await ...`, so the bridge needs the outer async IIFE around them.
 * @param {string} body
 */
export function panelExpression(body) {
  return `(async () => {\n${wrap(body)}\n})()`
}

/**
 * The login-name cookie (`YNOTE_LOGIN`) is **not** a secret - it is the account
 * name, and `youdao_auth_status` already reports it from the cookie mode. The
 * session cookie is only read inside the script (by the shared preamble) and
 * never travels back.
 */
export function loginProbeBody() {
  return `
const loginName = (() => {
  const all = String((typeof document !== 'undefined' && document.cookie) || '')
  for (const part of all.split(';')) {
    const at = part.indexOf('=')
    if (at < 0) continue
    if (part.slice(0, at).trim() !== 'YNOTE_LOGIN') continue
    const raw = part.slice(at + 1).trim()
    try {
      return decodeURIComponent(raw)
    } catch (error) {
      return raw
    }
  }
  return ''
})()
if (!cstk) {
  return {
    ok: false, loggedIn: false, rootId: '', username: loginName,
    error: '这个页面还没有登录会话：先登录一次（扫码/验证码），再点「检测登录」',
  }
}
const resolved = await resolveOne('/')
if (!resolved.ok) {
  return { ok: false, loggedIn: false, rootId: '', username: loginName, error: resolved.error }
}
const root = resolved.entries.length ? resolved.entries[0] : null
if (!root) {
  return { ok: false, loggedIn: false, rootId: '', username: loginName, error: '根目录读出来是空的：这个会话可能不完整' }
}
return { ok: true, loggedIn: true, rootId: root.id, username: loginName, error: '' }
`
}

/** Account-field candidates, most specific first. Nothing guesses at a text box. */
export const USERNAME_SELECTORS = Object.freeze([
  'input[name="account"]',
  'input[name="username"]',
  'input[name="email"]',
  'input[name="phone"]',
  'input[name="mobile"]',
  'input[type="email"]',
  'input[type="tel"]',
  'input[id="account"]',
  'input[id="username"]',
  'input[autocomplete="username"]',
  'input[placeholder*="邮箱"]',
  'input[placeholder*="手机"]',
  'input[placeholder*="账号"]',
  'input[placeholder*="帐号"]',
])

/** Password-field candidates. */
export const PASSWORD_SELECTORS = Object.freeze([
  'input[type="password"]',
  'input[name="password"]',
  'input[id="password"]',
  'input[placeholder*="密码"]',
])

/**
 * Type the account into the login form. **Never clicks anything.**
 *
 * Returns `{ ok, autofilled, userFilled, passFilled, userSelector, passSelector,
 * page, reason }` - the page title/URL are included because this form's markup is
 * not verified against the live site (docs/设计/youdao.md), so the message the
 * user gets can say *where* it looked.
 *
 * @param {string} username
 * @param {string} password
 */
export function autofillBody(username, password) {
  return `
const wantedUser = ${literal(username)}
const wantedPass = ${literal(password)}
const userSelectors = ${literal([...USERNAME_SELECTORS])}
const passSelectors = ${literal([...PASSWORD_SELECTORS])}
function visible(node) {
  if (!node || node.disabled === true || node.readOnly === true) return false
  if (typeof node.getClientRects === 'function' && node.getClientRects().length === 0) return false
  return true
}
function pickOne(selectors) {
  for (const selector of selectors) {
    let found = []
    try {
      found = Array.prototype.slice.call(document.querySelectorAll(selector))
    } catch (error) {
      found = []
    }
    for (const node of found) {
      if (visible(node)) return { node: node, selector: selector }
    }
  }
  return { node: null, selector: '' }
}
function fill(node, value) {
  if (!node) return false
  try {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
    if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(node, value)
    else node.value = value
  } catch (error) {
    node.value = value
  }
  try {
    node.dispatchEvent(new Event('input', { bubbles: true }))
    node.dispatchEvent(new Event('change', { bubbles: true }))
    if (typeof node.focus === 'function') node.focus()
  } catch (error) {
    // A page that swallows events still got the value; do not fail the autofill.
  }
  return true
}
const user = pickOne(userSelectors)
const pass = pickOne(passSelectors)
const userFilled = fill(user.node, wantedUser)
const passFilled = fill(pass.node, wantedPass)
const page = (typeof document !== 'undefined' && document.title ? document.title : '') + ' @ ' + (typeof location !== 'undefined' && location.href ? location.href : '')
const autofilled = userFilled && passFilled
let reason = ''
if (autofilled) reason = ''
else if (!user.node && !pass.node) reason = '这个页面里没找到账号/密码输入框（可能已经登录，或登录框在别的页面）'
else if (!user.node) reason = '找到了密码框，但没找到账号框'
else if (!pass.node) reason = '找到了账号框，但没找到密码框'
else reason = '两个框都找到了但填不进去（页面可能锁了输入）'
return {
  ok: autofilled, autofilled: autofilled, userFilled: userFilled, passFilled: passFilled,
  userSelector: user.selector, passSelector: pass.selector, page: page, reason: reason,
}
`
}
