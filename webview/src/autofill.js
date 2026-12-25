/**
 * 「密码本式自动填充」的**宿主那一半**（0.14.0）。
 *
 * 需求（一句话）：有的站登录账户后不能自动登录，但能记住输入过的账号密码；保存后点击输入框会弹出候选项，
 * 点选对应项就会把账号密码一起填入；有的站进入后则会直接填好。
 *
 * 页面那一半（面板 / 填值 / 深浅色）在 `autofill-script.js`；这里只做编排：
 *   1. 问页面"现在是不是登录页"（可见密码框，与 `login.js` / `session-resume.js` 同一段脚本）；
 *   2. 当前 host → 站点段里的候选账户（`pickSiteForUrl` 认定的那条排第一，其余同 host 的跟上）；
 *   3. 只读凭据服务拿密码（`webview/<name>` 优先、`webvault/<name>` 回退）；
 *   4. 把面板注入页面（**每个页面只挂一次**，有界：最多 3 次、间隔 1.5 秒）；
 *   5. 站点级 `autofill` 是 `submit` 时才点登录（沿用 `loginFlow` + `login-gate`）。
 *
 * 为什么不需要改 `client.js`：页面脚本走**已有的** `eval` 命令通道
 * （`runPageCommand(hub, 'eval', { code })` → 客户端 `executeJavaScript`），与登录 / 会话恢复同一条路。
 *
 * 四条硬约定：
 *   - **密码不落地**：密码只出现在① 传给页面脚本的参数（页面要它填表，避不开）② 输入框的 `value`。
 *     **绝不**写进 `window`、DOM 文本、属性、localStorage / cookie、日志、结论或 details；
 *     本文件返回的任何字符串都先过 `scrub()`（客户端 / 页面原文里若带上密码就抹掉）。
 *   - **同一个页面只挂一次**：`window.__dshAutofill` 是标记，重复注入直接返回 `already`。
 *   - **有界**：一次触发最多 3 次注入（间隔 1.5 秒）；同一地址 30 秒内失败过就不再整轮重试；
 *     失败只记一笔（`autofillStatus()` 能看到），不推 notice、不刷屏；`submit` 另加每站 5 分钟冷却。
 *   - **不抢登录**：`submit` 抢 `login-gate.js` 的闸（与 `page_login` / 看门狗共用），抢不到如实说。
 *
 * 触发点（都只调 `maybeAutofill`，不复制逻辑）：
 *   - `tools.js` 的 `openPageWithSession`：`open` / `tab_new` / 抽屉里点站点行，落地之后；
 *   - `login-watchdog.js` 的 tick：当前页变成登录页时。
 */
import { AUTOFILL_MARKER_VERSION, buildAutofillCode } from './autofill-script.js'
import { resolveDshHome } from './home.js'
import { beginLogin, endLogin } from './login-gate.js'
import { loginFlow } from './login.js'
import { probeState, waitForState } from './login-steps.js'
import { jsonSafe, runPageCommand } from './runner.js'
import { captureAfterLogin, pickSiteForUrl } from './session-resume.js'
import { readSitesStore, readSiteSecret } from './sites-store.js'

export { AUTOFILL_MARKER_VERSION }

/** 一次触发里最多注入几次（使用者要求：每次导航后最多 3 次）。 */
export const AUTOFILL_ATTEMPTS = 3
/** 两次注入之间的间隔。 */
export const AUTOFILL_RETRY_MS = 1_500
/** 同一个地址注入失败之后，多久之内不再整轮重试（避免看门狗每 5 秒刷一次失败）。 */
export const AUTOFILL_FAILURE_TTL_MS = 30_000
/** `submit` 模式下同一个站点两次自动提交之间的最小间隔。 */
export const AUTOFILL_SUBMIT_COOLDOWN_MS = 5 * 60_000
/** 一次最多列几条已保存账户（面板不是管理界面）。 */
const CANDIDATE_LIMIT = 5
/** 探密码框 / 注入的等待上限（都不碰网络，几十毫秒到一两秒）。 */
const PROBE_WAIT_MS = 8_000
const INJECT_WAIT_MS = 15_000

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

/** URL → host（不是 http/https 就返回空串；`about:blank` 之类不参与站点匹配）。 */
function hostOf(value) {
  try {
    const parsed = new URL(String(value ?? ''))
    if (!['http:', 'https:'].includes(parsed.protocol)) return ''
    return parsed.host.toLowerCase()
  } catch {
    return ''
  }
}

/** 失败缓存 / 提交冷却的键：去掉 hash 的地址（OA 这类站会在 `#` 后不停改地址）。 */
function pageKey(url) {
  const raw = asText(url)
  if (!raw) return ''
  const at = raw.indexOf('#')
  return at >= 0 ? raw.slice(0, at) : raw
}

/**
 * 把密码从任何要外露的字符串里抹掉。
 *
 * 为什么需要：`runPageCommand` 失败时 `summary` 里带的是客户端 / 页面的**原文**，
 * 而这次 `eval` 的参数里就有密码。宁可多抹一遍，也不许它进结论或日志（与 `login.js` 同一做法）。
 */
function scrub(text, secrets) {
  let value = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 3) continue
    value = value.split(secret).join('***')
  }
  return value
}

// ---------------------------------------------------------------- 进程内记账

/** 进程内那一份运行时（`installAutofill` 装、`resetAutofill` 清）。 */
let active = null

function baseResult() {
  return {
    attempted: false,
    handled: false,
    injected: false,
    filled: false,
    submitted: false,
    already: false,
    mode: '',
    site: '',
    url: '',
    rows: 0,
    attempts: 0,
    reason: '',
  }
}

/**
 * 装好"自动填充"这一段：登记 `ctx` / `hub`，并把清理挂到 `ctx.effect` 上（**可逆**）。
 *
 * 清理必须做：失败缓存 / 提交冷却 / 计数都是进程内记账，插件关掉再开（`set_bundle` off → on）
 * 必须从零开始——否则那个站看起来"再也不填了"（`session-restore-watch.js` 同一个教训）。
 *
 * @param {object} ctx 插件上下文
 * @param {object} hub 命令通道
 * @returns {{installed:boolean, version:number, already:boolean}}
 */
export function installAutofill(ctx, hub) {
  const already = active !== null
  active = {
    ctx,
    hub,
    dshHome: resolveDshHome(),
    startedAt: Date.now(),
    calls: 0,
    injected: 0,
    filled: 0,
    submitted: 0,
    failures: new Map(),
    submitAt: new Map(),
    last: null,
  }
  ctx.effect(function () {
    return function () { resetAutofill('插件卸载 / 禁用') }
  }, 'webview: 密码本自动填充')
  return { installed: true, version: AUTOFILL_MARKER_VERSION, already }
}

/** 清掉进程内记账（幂等；`ctx.effect` 的清理函数调它）。 */
export function resetAutofill(reason) {
  const had = active
  active = null
  return {
    reset: had !== null,
    calls: had?.calls ?? 0,
    injected: had?.injected ?? 0,
    filled: had?.filled ?? 0,
    submitted: had?.submitted ?? 0,
    reason: String(reason ?? ''),
  }
}

/** 排障用（只读、**不含任何密码**）：这段还活着没有、跑过几次、最后一次结论是什么。 */
export function autofillStatus() {
  if (active === null) return { installed: false }
  return {
    installed: true,
    version: AUTOFILL_MARKER_VERSION,
    elapsedMs: Date.now() - active.startedAt,
    calls: active.calls,
    injected: active.injected,
    filled: active.filled,
    submitted: active.submitted,
    last: active.last === null ? null : { ...active.last },
  }
}

// ---------------------------------------------------------------- 编排

/**
 * 「这一页要不要填」。**唯一的实现**：页面打开之后、"当前页变成登录页"时都调它。
 *
 * @param {{ctx?:object, hub?:object, url?:string, dshHome?:string, via?:string, submit?:boolean}} input
 *   `submit:false` 压掉 `submit` 模式的提交（看门狗那条路自己还有一套登录上限，不该被这里再提交一次）；
 *   `via` 只写进结论（`open` / `watchdog` / …），不参与判断。
 * @returns {Promise<object>} 见 `baseResult()`；`reason` 永远是人能看懂的中文，**永远不含密码**。
 */
export async function maybeAutofill(input) {
  const runtime = active
  const ctx = input?.ctx ?? runtime?.ctx
  const hub = input?.hub ?? runtime?.hub
  const dshHome = input?.dshHome ?? runtime?.dshHome ?? resolveDshHome()
  const via = asText(input?.via) || 'unknown'
  const out = baseResult()
  out.url = asText(input?.url)
  /** 这次摸到的密码（只用来抹除，绝不外露）。 */
  const secrets = []

  const scratch = function (text) { return scrub(text, secrets).slice(0, 160) }
  const pick = function (value) {
    return {
      attempted: value.attempted === true,
      handled: value.handled === true,
      injected: value.injected === true,
      filled: value.filled === true,
      submitted: value.submitted === true,
      mode: value.mode,
      site: value.site,
      url: value.url,
      rows: value.rows,
      attempts: value.attempts,
      reason: value.reason,
    }
  }
  /** 统一的出口：抹密码 + 记一笔"最后一次结论"（`autofillStatus()` 读它）。 */
  const done = function (reason) {
    out.reason = scrub(reason, secrets)
    if (runtime) runtime.last = { at: new Date().toISOString(), via, ...jsonSafe(pick(out)) }
    return out
  }

  if (!hub || typeof hub.enqueue !== 'function') return done('没有命令通道（客户端半边没挂上）')
  if (runtime) runtime.calls += 1

  // 1. 先**快探一次**，只用来回答两件事：现在页面是什么地址、这个 host 是不是我们认识的站点。
  //    不认识的 host 立刻收工——普通网页上白等 8 秒是实打实的体验损失（0.16.0 联调时量到过）。
  const first = await probeState(hub, function () { return PROBE_WAIT_MS })
  out.attempted = true
  if (!first.ok) return done(`探不到页面：${first.reason || '页面没回扫描结果'}`)
  let pageUrl = asText(first.state?.url) || out.url
  out.url = pageUrl
  const host = hostOf(pageUrl)
  if (!host) return done('当前地址不是 http/https，不参与站点匹配')
  const store = await readSitesStore(dshHome)
  const sameHost = store.sites.filter(function (site) { return hostOf(site.url) === host })
  if (sameHost.length === 0) return done(`站点里没有 host 为 ${host} 的站`)

  // 2. 认识这个站，才**等表单出现**：SPA 在 `did-finish-load` 之后才画首屏（真机：泛微 OA 要 1~3 秒），
  //    只探一次会把"还没画出来"当成"这不是登录页"，于是自动填充整轮放弃。
  let visible = Number(first.state?.password?.visible ?? 0)
  if (!(visible > 0)) {
    const again = await waitForState(hub, function () { return PROBE_WAIT_MS }, PROBE_WAIT_MS, function (state) {
      return Number(state?.password?.visible) > 0
    })
    pageUrl = asText(again.state?.url) || pageUrl
    out.url = pageUrl
    visible = Number(again.state?.password?.visible ?? 0)
    if (!(visible > 0)) {
      return done(again.waitedMs > 0
        ? `等了 ${Math.round(again.waitedMs / 1000)} 秒页面上仍没有可见密码框（不是登录页，或已经是登录态）`
        : '页面上没有可见密码框（不是登录页，或已经是登录态）')
    }
  }

  // 3. host → 站点（同 host 多条就都列出来，最多 5 条）
  const picked = pickSiteForUrl(store.sites, pageUrl)
  const ordered = []
  if (picked.site) ordered.push(picked.site)
  for (const site of sameHost) {
    if (ordered.length >= CANDIDATE_LIMIT) break
    if (ordered.indexOf(site) < 0) ordered.push(site)
  }
  const primary = ordered[0]
  out.site = primary.name
  const mode = asText(primary.autofill) || 'fill'
  out.mode = mode
  if (mode === 'off') return done('这个站设了 autofill:"off"：不注入、不填充、也不自动登录')

  // 3. 失败缓存：同一个地址刚失败过就不再整轮重来（失败只记一笔，不刷屏）
  const key = pageKey(pageUrl)
  const failure = runtime ? runtime.failures.get(key) : undefined
  if (failure && Date.now() - failure.at < AUTOFILL_FAILURE_TTL_MS) {
    return done(`这个地址 ${Math.round((AUTOFILL_FAILURE_TTL_MS - (Date.now() - failure.at)) / 1000)} 秒内刚失败过（${failure.reason}），这次不重试`)
  }

  // 4. 取账号 + 密码（只读凭据服务；密码进 `secrets` 用于抹除与填表，**绝不进结论**）
  const rows = []
  let noUsername = 0
  for (const site of ordered) {
    if (rows.length >= CANDIDATE_LIMIT) break
    const username = asText(site.username)
    if (!username) { noUsername += 1; continue }
    const secret = await readSiteSecret(ctx, site.name)
    if (secret.unavailable === true) return done('宿主没有 credentials 服务，密码读不出来（不能瞎填）')
    if (secret.error) return done(`凭据服务读取出错：${secret.error}`)
    if (secret.configured !== true || secret.password.length === 0) continue
    secrets.push(secret.password)
    rows.push({ username, password: secret.password, site: site.name })
  }
  out.rows = rows.length
  if (rows.length === 0) {
    return done(noUsername > 0
      ? '这些站没存账号（page_site_edit 加 username）或没存密码（page_site_password 存一次）'
      : '这些站没存密码（page_site_password 存一次才有得填）')
  }
  // 候选顺序：先按 `pickSiteForUrl` 认定的那一条，其余同 host 的跟在后面
  out.site = rows[0].site

  // 5. 注入（有界：最多 3 次、间隔 1.5 秒；同一个页面只挂一次，重复注入返回 already）
  const code = buildAutofillCode({ site: rows[0].site, fill: true, rows })
  let verdict = null
  let lastReason = ''
  while (out.attempts < AUTOFILL_ATTEMPTS) {
    out.attempts += 1
    const outcome = await runPageCommand(hub, 'eval', { code }, INJECT_WAIT_MS)
    if (outcome.failed === true) {
      lastReason = outcome.summary
      await sleep(AUTOFILL_RETRY_MS)
      continue
    }
    const value = outcome.value?.value ?? {}
    if (value.ok === true) { verdict = value; break }
    lastReason = `${value.reason ?? '注入没成功'}${value.message ? `（${value.message}）` : ''}`
    // 页面已经把登录框撤掉了（比如刚好登录成功）：不是失败，别再试
    if (value.reason === 'no-password-field') break
    await sleep(AUTOFILL_RETRY_MS)
  }

  if (verdict === null) {
    const short = scratch(lastReason)
    if (runtime) runtime.failures.set(key, { at: Date.now(), reason: short })
    return done(`注入没成功：${short || `试了 ${out.attempts} 次都没成`}`)
  }
  out.handled = true
  out.injected = true
  out.already = verdict.already === true
  out.filled = verdict.filled === true
  out.rows = Number(verdict.rows) || out.rows
  if (runtime) {
    runtime.injected += 1
    if (out.filled) runtime.filled += 1
    runtime.failures.delete(key)
  }
  out.reason = out.already
    // 重复触发（看门狗每 15 秒看一眼）时说"已经挂上了"，不要每次都喊"刚填进去"——那是假话
    ? `密码本面板早就在这一页上（${out.rows} 个已保存账户${out.filled ? '，账号密码已经填好' : ''}）；点一下输入框就会弹出来`
    : out.filled
      ? `已把账号与密码填进登录表单（没提交）；点一下输入框会弹出 ${out.rows} 个已保存账户`
      : `密码本面板已挂上（${out.rows} 个已保存账户），但这次没填进去（页面上没有账号框，或密码框不可写）`

  // 6. `submit` 模式：才点登录，沿用 `loginFlow`（与 page_login 同一份实现，走 login-gate 那把闸）
  if (mode !== 'submit' || input?.submit === false) return done(out.reason)
  const lastAt = runtime ? (runtime.submitAt.get(out.site) ?? 0) : 0
  if (runtime && Date.now() - lastAt < AUTOFILL_SUBMIT_COOLDOWN_MS) {
    return done(`已填好（autofill:"submit"），但「${out.site}」${Math.round((AUTOFILL_SUBMIT_COOLDOWN_MS - (Date.now() - lastAt)) / 1000)} 秒内已经提交过一次，这次不重复点登录`)
  }
  const taken = beginLogin(out.site, 'autofill')
  if (taken.ok !== true) {
    return done(`已填好，但没有提交：另一段登录正在跑（「${taken.holder.site}」，来源 ${taken.holder.source}）`)
  }
  if (runtime) runtime.submitAt.set(out.site, Date.now())
  let login
  try {
    login = await loginFlow({ site: out.site, submit: true }, ctx, hub, dshHome)
  } catch (error) {
    login = { ok: false, summary: `登录流程异常：${error?.message ?? error}` }
  } finally {
    endLogin(taken.ticket)
  }
  if (login?.ok === true) {
    out.submitted = true
    if (runtime) runtime.submitted += 1
    // 登录成功顺手存一份会话快照（与 page_login / 看门狗一致）；存不上不影响结论
    const saved = await captureAfterLogin(hub, out.site, dshHome)
    return done(`已用保存的账号密码自动登录：${asText(login.url) || '(地址未变)'}`
      + (saved?.ok === true ? '（会话快照也存了）' : `（会话快照没存成：${saved?.reason ?? '未知原因'}）`))
  }
  return done(`已填好并发起登录，但没进去：${asText(login?.reason) || asText(login?.summary) || '登录流程没给原因'}`)
}

/**
 * 把一次 `maybeAutofill` 的结论念成一句话（`page_open` 的结论里要用）。
 *
 * `attempted:false`（这次根本没插手）时返回空串——调用方据此不往结论里加噪音。
 */
export function autofillLine(result) {
  if (!result || result.attempted !== true) return ''
  if (result.handled === true) return `自动填充：${result.reason}`
  return `自动填充：没做——${result.reason}`
}
