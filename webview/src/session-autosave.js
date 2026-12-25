/**
 * 会话**自动保存**（0.12.0；判据 0.12.1 返工）：扫码 / 人工登录之后，没人会去调 `page_session_save`,
 * 所以那条路径**从来存不下快照**——`sessions.json` 里永远只有"账号密码登录成功"那几个站。
 * 这个文件补的正是"存"这一侧：定时看当前活动页，一旦它已经是登录态、而它又对得上站点段的某个站，
 * 就自己抓一份存下来，下次打开（`session-resume.js`）才有的可恢复。
 *
 * 一次 tick 只做六件事，**全部复用现有实现**（一条也不在这里重写）：
 *   1. `state` 命令读当前活动页（url / title / loading），空白页 / 还在加载就等下一轮；
 *   2. url 的 host 对得上站点段的某一条（`session-resume.js` 的 `pickSiteForUrl`——**同一份**
 *      匹配逻辑：同 host 多条站点时只认路径前缀最长的那个，并列就放弃，绝不把 A 站的会话存到 B 站名下）；
 *   3. 一次 `eval` 同时取齐：可见 `input[type=password]` 数、`localStorage.userToken` 的
 *      **长度**（不返回值本身）、`localStorage` 条数、可读 cookie 条数、`__appKit_userInfo`
 *      解包后的登录标志。一个脚本一次往返，判据是原子的——分两次探的话中间页面一跳就会拿旧判断去存新页面；
 *   4. 判登录态（**只认页面事实**，详见 `loginEvidence`）：
 *      - 有可见密码框 → 没登录，不存；
 *      - `__appKit_userInfo` 在 → **它是权威**：解包后有非空 `id/userId/uid/email/name` 或
 *        `isLogin/loggedIn === true` 才算登录；否则一律不算（`userToken` 非空也不认）；
 *      - URL 命中 `/sign_in` `/login` `/register` … → 不存（唯一例外：权威证据已证明登录了）；
 *      - 没有 `__appKit_userInfo` 的站 → 退化为"无密码框且 localStorage 非空"；
 *      - 可读 cookie 且 storage 非空 → 也算（通用强证据）；
 *      - `userToken` **只能辅助**：它是 storage 里唯一一项时不算证据。
 *
 * **0.12.2 补的另一侧是"写回"**：判定"当前页未登录"之后不再只记一笔就走——磁盘上该站的快照
 * 自己看起来像登录态（同一套 `loginEvidence`，**只有 `userToken` 仍不算**）就把快照写回去，
 * 写回本身复用 `session-snapshot.js` 的 `restoreSession()`（cookie + storage + 导航到站点根），
 * 细节与上限在 `session-restore-watch.js`。起因是真机事故：宿主重启后那一页是**客户端自己**
 * 恢复出来的，绕过了宿主的恢复路径（只有 `page_open` / 站点意图才走 `session-resume.js`），
 * 于是"快照好好躺在 `sessions.json` 里，却没人写回"，页面一路停在 `/sign_in`。
 *
 * **0.12.3 补的是"写回成功之后"**（真机实测：写回后页面会自己换发 / 丢掉 token）：
 *   1. `restoreSession` 改成导航到**站点根**（`/sign_in` 上刷新等于再让登录页清一次 token）；
 *   2. 写回且稳 8 秒判成功后，`session-restore-watch.js` 会**立刻重存一份快照**（`resaved`）。
 *      这是**唯一**允许绕过 `AUTOSAVE_SITE_COOLDOWN_MS` 的保存：本文件看到 `resaved.ok`
 *      就记进 `saved[]` 与 `perSite`，所以紧接着的普通 tick 照旧被 5 分钟冷却挡住。
 *
 * 为什么 0.12.1 要返工（实测事故）：0.12.0 认"`userToken` 非空"，而 DeepSeek 的 `/sign_in` 登录页
 * **没有可见密码框**、boot 时还**自己生成 30 字符的 `userToken`**——于是每 5 分钟用"未登录"的快照
 * 覆盖掉真正的登录快照，等于把恢复功能弄坏。坏快照不需要额外清理：新判据不再写它，
 * 成功登录之后自然被新快照覆盖。
 *
 *
 * 有界 / 不打架（与自动登录看门狗同一套立场）：
 *   - 客户端还没挂上（没人轮询）→ 这一轮跳过，**不算失败**；
 *   - 队列里已经有命令 → 让路（别往人正在做的事中间插一条 `state`）；
 *   - 有人正在登录（客户端意图 / `page_login` / 会话恢复 / 看门狗）→ 让路，
 *     登录那一侧成功之后自己会存（`captureAfterLogin`），这里再动手就是重复；
 *   - 上一轮还没跑完 → 跳过，绝不叠着跑；
 *   - 抓回来的 host 与判定时的 host 不一致（页面半路跳走了）→ 丢掉这一份，不写。
 *
 * 可观测性：每一次 tick 的结论落在 `<DSH_HOME>/webview/autosave.json`（原子写，留最近 8 条），
 * 同时按 `ctx.logger` 记一行（`debug`：20 秒一条不该灌满正常日志）。运行时数据一律放 `<DSH_HOME>`。
 *
 * 生命周期：`startSessionAutosave` 只在**进程内**留一份；`index.js` 用 `ctx.effect` 包住，
 * 插件卸载 / 禁用时清掉定时器（`stopSessionAutosave`），不会留下一个自己还动手的孤儿。
 */
import { mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { resolveDshHome } from './home.js'
import { exportCookies } from './cookie-vault.js'
import { loginInFlight } from './login-gate.js'
import { jsonSafe, runPageCommand } from './runner.js'
import { pickSiteForUrl } from './session-resume.js'
import { tryRestoreSnapshot } from './session-restore-watch.js'
import { captureSession } from './session-snapshot.js'
import { saveSession } from './session-store.js'
import { readSitesStore } from './sites-store.js'
import { LIBRARY_DIR } from './store.js'

/** 节拍：默认 20 秒一次（设置页 / `settings.json` 关得掉，见 `settings.js` 的 `autoSaveSession`）。 */
export const AUTOSAVE_INTERVAL_MS = 20_000
/** 同一个站点两次自动保存之间的最小间隔（抓取失败也算一次）。 */
export const AUTOSAVE_SITE_COOLDOWN_MS = 5 * 60_000
/** 启动后等多久跑第一轮：给客户端 2 秒挂上长轮询（与看门狗同一口径再放宽一点）。 */
const FIRST_TICK_DELAY_MS = 3_000

/** 读 `state` 的等待上限（不碰网络，正常几十毫秒）。 */
const STATE_WAIT_MS = 6_000
/** 探页面（密码框 + storage）的等待上限。 */
const PROBE_WAIT_MS = 8_000
/** 抓一份会话的等待上限（`captureSession` 默认 30 秒，这里收窄到 20 秒：节拍是 20 秒）。 */
const CAPTURE_WAIT_MS = 20_000
/** 状态文件里留最近几条 tick。 */
const STATUS_TICKS = 8
/** 状态文件里留最近几次成功保存。 */
const SAVED_KEEP = 8
/** DeepSeek 口径的登录凭证键（宿主已确认：`userToken` 在 localStorage 里，JS 可读写）。 */
export const LOGIN_TOKEN_KEY = 'userToken'
/**
 * DeepSeek 的用户信息键（0.12.1）：**这才是"登录了"的证据**。
 *
 * 实测形状（2026-11-16，`/sign_in` 未登录页）：值是 JSON 字符串，但外面还包了一层
 * `{"value":{"id":""},"__version":0}`——未登录时 `id` 是**空串**。所以判据必须解包后再看标识，
 * 不能只看"这个键在不在"（未登录页也有），也不能只看 `userToken`（那个 30 字符的 token 登出状态照样生成）。
 */
export const APP_USER_INFO_KEY = '__appKit_userInfo'
/** 登录 / 注册页的 URL 形状：命中就**不认这一页**（`/sign_in` `/login` `/register` …，只看 path 与 query）。 */
export const LOGIN_URL_RE = /\/(?:sign_?in|log_?in|sign_?up|register|auth)(?=[/?#.]|$)/i

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 这个 URL 是不是登录 / 注册页（0.12.1）。
 *
 * 只看 **path + query**（host 无关，也不看 hash）：`https://chat.deepseek.com/sign_in` 命中，
 * `https://chat.deepseek.com/a/chat/s/xxx` 不命中；`?next=/login` 这种查询串里的跳转目标也算命中。
 * 不是绝对 URL（读不出来）时整串看——**拿不准就按"像登录页"处理**，宁可这一轮不存。
 *
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
export function isLoginUrl(rawUrl) {
  const text = asText(rawUrl)
  if (text === '') return false
  let target = text
  try {
    const parsed = new URL(text)
    target = `${parsed.pathname}${parsed.search}`
  } catch {
    // 不是绝对 URL：整串看（下面那条正则仍然要求 `/xxx` 形状）
  }
  return LOGIN_URL_RE.test(target)
}

/** 状态文件的路径：与 `library.json` / `sessions.json` 同一个目录。 */
export function autosaveStatusFile(dshHome = resolveDshHome()) {
  return path.join(dshHome, LIBRARY_DIR, 'autosave.json')
}

/**
 * 一次 `eval` 取齐判定所需的页面事实：可见密码框数 / `userToken` 长度 / storage 条数 /
 * 可读 cookie 条数 / `__appKit_userInfo` 的**登录标志**（解包后只回布尔与条数，不回值）。
 *
 * 为什么合成一个脚本：分两次探的话，"没有密码框"和"有用户信息"之间页面可以跳一次，
 * 那就变成拿旧判断去存新页面了。**只回长度与布尔，不回任何值**——token / 用户信息不进命令回包、
 * 不进日志、不进对话。脚本随命令下发（`toString()` 后在网页里跑），所以不许引用模块作用域
 * （与 `page-scripts.js` 同约定）。
 *
 * 0.12.1 的判据改动全在页面这一侧：`__appKit_userInfo` 可能包在 `{value,__version}` 里（实测就是这样），
 * 所以这里**逐层解包**（最多 3 层）再找 `id / userId / uid / email / name` 与 `isLogin / loggedIn`。
 */
export const AUTOSAVE_PROBE = '(function(){'
  + 'var all=document.querySelectorAll("input[type=password]"),v=0;'
  + 'for(var i=0;i<all.length;i++){if(all[i].getClientRects().length>0)v++}'
  + 'var present=false,len=0,count=0,cookies=0;'
  + 'try{var t=localStorage.getItem(' + JSON.stringify(LOGIN_TOKEN_KEY) + ');'
  + 'present=t!==null;len=present?String(t).length:0;count=localStorage.length;'
  + 'if(typeof document.cookie==="string"&&document.cookie!==""){cookies=document.cookie.split(";").length}}'
  + 'catch(e){return {ok:false,all:all.length,visible:v,url:String(location.href||""),'
  + 'reason:"localStorage 读不出来："+String((e&&e.message)||e)}}'
  + 'var ui={present:false,parsed:false,loggedIn:false,identity:false,unwrapped:0};'
  + 'try{var raw=localStorage.getItem(' + JSON.stringify(APP_USER_INFO_KEY) + ');'
  + 'if(raw===null){raw=sessionStorage.getItem(' + JSON.stringify(APP_USER_INFO_KEY) + ')}'
  + 'if(raw!==null){ui.present=true;var obj=null;try{obj=JSON.parse(String(raw))}catch(e3){obj=null}'
  + 'var d=0;while(obj&&typeof obj==="object"&&d<3&&obj.value!==undefined){'
  + 'var nv=obj.value;if(typeof nv==="string"){try{obj=JSON.parse(nv)}catch(e4){obj=null}}else{obj=nv}'
  + 'd=d+1;ui.unwrapped=d}'
  + 'if(obj&&typeof obj==="object"){ui.parsed=true;var f=["id","userId","uid","email","name"],i2,k;'
  + 'for(i2=0;i2<f.length;i2++){k=obj[f[i2]];'
  + 'if(k!==undefined&&k!==null&&k!==false&&String(k).trim()!==""){ui.identity=true;break}}'
  + 'if(obj.isLogin===true||obj.loggedIn===true)ui.loggedIn=true}}'
  + '}catch(e5){}'
  + 'return {ok:true,all:all.length,visible:v,url:String(location.href||""),host:String(location.host||""),'
  + 'tokenPresent:present,tokenLength:len,storageCount:count,cookieCount:cookies,appUserInfo:ui}})()'

/**
 * 判登录态：**只认页面事实**（`kind` 就是"凭什么这么判"，会写进状态文件）。
 *
 * 优先级（0.12.1）：
 * 1. **`__appKit_userInfo` 存在时它是权威**：解包后有非空 `id/userId/uid/email/name` 或
 *    `isLogin/loggedIn === true` → 登录态；否则**未登录**——哪怕 `userToken` 非空也不认
 *    （实测登录页照样生成 30 字符 token，这正是把真快照覆盖掉的误判）。
 * 2. **登录 / 注册页的 URL** → 不认（唯一例外：上面那条权威证据已经证明登录了。
 *    URL 是启发式，用户的真实标识是事实；两者冲突时按事实走，否则"登录后仍停在 /sign_in"的站永远存不下）。
 * 3. **没有 `__appKit_userInfo` 的站** → 退化为"无可见密码框 且 storage 非空 且 URL 不命中黑名单"
 *    （密码框那一半在 `evaluate()` 里判，它更早一步）；
 * 4. 通用强证据：`document.cookie` 里有可读 cookie **且** storage 非空 → 也认
 *    （有些站把登录态一半放 cookie，光看 storage 会漏）。
 * 5. `userToken` **只能辅助**：它是 storage 里唯一的键时（哪怕非空）也不算证据。
 *
 * @param {{tokenPresent: boolean, tokenLength: number, storageCount: number, cookieCount?: number,
 *   loginUrl?: boolean, url?: string, appUserInfo?: object|null}} probe
 * @returns {{loggedIn: boolean, kind: string, reason: string}}
 */
export function loginEvidence(probe) {
  const tokenLength = Number(probe?.tokenLength ?? 0)
  const tokenPresent = probe?.tokenPresent === true
  const storageCount = Number(probe?.storageCount ?? 0)
  const cookieCount = Number(probe?.cookieCount ?? 0)
  const loginUrl = probe?.loginUrl === true
  const app = probe?.appUserInfo && typeof probe.appUserInfo === 'object' ? probe.appUserInfo : null
  const appPresent = app?.present === true
  const appLoggedIn = appPresent && (app.loggedIn === true || app.identity === true)
  const tokenNote = tokenLength > 0
    ? `页面上 ${LOGIN_TOKEN_KEY} 长度 ${tokenLength}（登录页也会生成，只能算辅助）`
    : '没有可用的用户标识'

  // 1. DeepSeek 口径：权威证据
  if (appPresent) {
    if (appLoggedIn) {
      return { loggedIn: true, kind: app.identity === true ? 'appkit-identity' : 'appkit-flag', reason: '' }
    }
    return {
      loggedIn: false,
      kind: 'appkit-logged-out',
      reason: `${APP_USER_INFO_KEY} 看起来还在（解包 ${Number(app.unwrapped ?? 0)} 层）但里面没有用户标识、也没有 isLogin/loggedIn：未登录；${tokenNote}`,
    }
  }

  // 2. 登录 / 注册页：不认
  if (loginUrl) {
    return { loggedIn: false, kind: 'login-url', reason: `${asText(probe?.url) || '当前页'} 是登录 / 注册页（URL 命中登录页形状）：不存` }
  }

  // 3. 通用退化：storage 非空，但"只有 userToken 这一项"不算（它可能还是空串，也可能只是登录页的产物）
  const tokenOnlyStorage = tokenPresent && storageCount <= 1
  if (storageCount > 0 && !tokenOnlyStorage) return { loggedIn: true, kind: 'storage', reason: '' }
  // 4. 通用强证据：cookie + storage
  if (cookieCount > 0 && storageCount > 0) return { loggedIn: true, kind: 'cookie-storage', reason: '' }
  // 5. token 单独不成证据
  if (tokenPresent && tokenLength > 0) {
    return { loggedIn: false, kind: 'token-only', reason: `storage 里只有 ${LOGIN_TOKEN_KEY} 这一项（长度 ${tokenLength}）：token 只是辅助证据，不能单独算登录` }
  }
  if (tokenPresent) {
    return { loggedIn: false, kind: 'token-empty', reason: `页面上有 ${LOGIN_TOKEN_KEY} 这个键但值是空的（还不算登录态）` }
  }
  return { loggedIn: false, kind: 'no-evidence', reason: `页面上没有 ${LOGIN_TOKEN_KEY}、也没有 ${APP_USER_INFO_KEY}，localStorage 也是空的：没有登录态证据` }
}

/** 探一次当前页（密码框 / token 长度 / storage 条数 / cookie 条数 / appkit 标志）。读不到回 `ok:false`，**不把未知当已登录**。 */
async function probePage(hub) {
  const outcome = await runPageCommand(hub, 'eval', { code: AUTOSAVE_PROBE }, PROBE_WAIT_MS)
  if (outcome.failed === true) return { ok: false, reason: outcome.summary }
  const value = outcome.value?.value
  if (!value || value.ok !== true) return { ok: false, reason: String(value?.reason || '页面脚本没有返回值') }
  const visible = Number(value.visible)
  const url = String(value.url ?? '')
  const app = value.appUserInfo && typeof value.appUserInfo === 'object' ? value.appUserInfo : null
  return {
    ok: true,
    visible: Number.isFinite(visible) ? visible : null,
    all: Number.isFinite(Number(value.all)) ? Number(value.all) : null,
    url,
    host: String(value.host ?? ''),
    loginUrl: isLoginUrl(url),
    tokenPresent: value.tokenPresent === true,
    tokenLength: Number.isFinite(Number(value.tokenLength)) ? Number(value.tokenLength) : 0,
    storageCount: Number.isFinite(Number(value.storageCount)) ? Number(value.storageCount) : 0,
    cookieCount: Number.isFinite(Number(value.cookieCount)) ? Number(value.cookieCount) : 0,
    appUserInfo: app === null ? null : {
      present: app.present === true,
      parsed: app.parsed === true,
      loggedIn: app.loggedIn === true,
      identity: app.identity === true,
      unwrapped: Number.isFinite(Number(app.unwrapped)) ? Number(app.unwrapped) : 0,
    },
  }
}

/**
 * 造一只自动保存器。**不要直接调它**：进程内只许一份，用 `startSessionAutosave` 拿。
 *
 * @param {{ctx: object, hub: object, dshHome?: string, intervalMs?: number}} input
 */
function createAutosave(input) {
  const hub = input?.hub
  const ctx = input?.ctx
  const dshHome = input?.dshHome ?? resolveDshHome()
  const logger = ctx?.logger
  const statusFile = autosaveStatusFile(dshHome)
  const intervalMs = Number.isFinite(input?.intervalMs) && Number(input.intervalMs) > 0
    ? Math.max(1_000, Number(input.intervalMs))
    : AUTOSAVE_INTERVAL_MS

  const state = {
    startedAt: Date.now(),
    startedIso: new Date().toISOString(),
    stoppedReason: '',
    stoppedAt: '',
    timer: null,
    /// 正在跑一轮：防止定时器与上一轮叠在一起
    running: false,
    ticks: 0,
    failures: 0,
    /// 每一次成功落盘：`{site, at, cookieCount, storageCount, ms}`
    saved: [],
    /// 每一次写回（0.12.2）：`{site, at, action, url}`（`action` = restored / restore-ineffective / …）
    restored: [],
    /// 站点名 → 上次"尝试保存"的时间戳（毫秒）；**失败也记**（不重试）
    perSite: new Map(),
    /// 最近几条 tick 的结论（新的在前）
    recent: [],
    lastTick: null,
  }

  function status() {
    return {
      running: state.stoppedReason === '',
      pid: process.pid,
      startedAt: state.startedIso,
      stoppedAt: state.stoppedAt,
      stoppedReason: state.stoppedReason,
      elapsedMs: Date.now() - state.startedAt,
      ticks: state.ticks,
      intervalMs,
      cooldownMs: AUTOSAVE_SITE_COOLDOWN_MS,
      failures: state.failures,
      saved: state.saved.map(function (entry) { return { ...entry } }),
      restored: state.restored.map(function (entry) { return { ...entry } }),
      sites: [...state.perSite.entries()].map(function ([name, at]) {
        return { name, lastAttemptAt: new Date(at).toISOString() }
      }),
      lastTick: state.lastTick === null ? null : { ...state.lastTick },
      recent: state.recent.map(function (entry) { return { ...entry } }),
      statusFile,
    }
  }

  /** 落盘（原子写、尽力而为）：写不进去只记一行日志，**绝不**因此停掉自动保存。 */
  async function writeStatus() {
    const payload = { version: 1, updatedAt: new Date().toISOString(), ...jsonSafe(status()) }
    const tmp = `${statusFile}.${process.pid}.tmp`
    try {
      await mkdir(path.dirname(statusFile), { recursive: true })
      await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      await rename(tmp, statusFile)
    } catch (error) {
      logger?.warn?.(`webview: 自动保存状态写不进 ${statusFile}（${error?.code ?? 'unknown'}）：${error?.message ?? error}`)
    }
  }

  function schedule() {
    if (state.stoppedReason !== '') return
    state.timer = setTimeout(function () { void runTick() }, intervalMs)
    // `unref`：这只定时器不该让宿主进程"因为还挂着它"而退不掉
    if (typeof state.timer?.unref === 'function') state.timer.unref()
  }

  /** 停下：清定时器 + 落一次盘。**幂等**（第二次调用什么都不做）。 */
  function stop(reason) {
    const twice = state.stoppedReason !== ''
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
    }
    if (twice) return { stopped: false, reason: state.stoppedReason }
    state.stoppedReason = String(reason ?? '')
    state.stoppedAt = new Date().toISOString()
    void writeStatus()
    logger?.info?.(`webview: 会话自动保存已停（${state.stoppedReason}），共 ${state.ticks} 轮、存下 ${state.saved.length} 次`)
    return { stopped: true, reason: state.stoppedReason, ticks: state.ticks, saved: state.saved.length }
  }

  /**
   * 一整轮的判断。返回 `{action, site?, url?, reason?}`——它同时是状态文件里那一行，
   * 所以 action 的名字要能一眼看出"这轮走到哪一步就停了"。
   */
  async function evaluate() {
    const snap = hub.snapshot()

    // 0. 客户端在不在：不在就**不算失败**（浏览器还没打开 / 页面刚重启），等下一轮
    if (!snap.client || snap.client.polls === 0) {
      return { action: 'client-absent', reason: '客户端半边还没来轮询（浏览器没打开 / 页面没加载完）' }
    }
    // 队列里已经有命令：别往人正在做的事中间插一条 `state`
    if (snap.queued > 0) return { action: 'yield-queue', reason: `队列里还有 ${snap.queued} 条命令` }
    // 有人正在登录：**让路**（登录那一侧自己会存快照，这里再动手就是重复）
    const holder = loginInFlight()
    if (holder !== null) {
      return { action: 'yield-login', reason: `「${holder.site}」正在登录（来源 ${holder.source}，已 ${Math.round(holder.waitedMs / 1000)} 秒）` }
    }

    // 1. 当前活动页
    const stateOutcome = await runPageCommand(hub, 'state', {}, STATE_WAIT_MS)
    if (stateOutcome.failed === true) return { action: 'state-failed', reason: stateOutcome.summary }
    const pageState = stateOutcome.value ?? {}
    const url = asText(pageState.url)
    const title = asText(pageState.title)
    if (url === '') return { action: 'no-page', reason: '当前是空白页（还没打开任何地址）' }
    if (pageState.loading === true) return { action: 'loading', url, title, reason: `${url} 还在加载` }

    // 2. host → 站点（**复用**会话恢复那一份匹配：同 host 多条时选不出来就放弃，不猜）
    const store = await readSitesStore(dshHome)
    const picked = pickSiteForUrl(store.sites, url)
    if (!picked.site) return { action: 'no-site', url, title, reason: picked.reason }
    const siteName = picked.site.name

    // 3. 页面事实：有可见密码框 = 没登录（URL 黑名单在证据那一步判，好让"权威证据"有优先权）
    const probe = await probePage(hub)
    if (probe.ok !== true) return { action: 'probe-failed', site: siteName, url, title, reason: probe.reason }
    const passwordBox = probe.visible === null || probe.visible > 0

    // 4. 登录态证据（`__appKit_userInfo` 权威 → 登录页 URL → 通用退化；0.12.1）
    const evidence = loginEvidence({ ...probe, url: probe.url || url })
    // 这一轮"未登录"到底被哪一条挡住的（密码框 / 登录页 URL / 没有证据）：写回没成时要把原文说清
    const blocked = passwordBox
      ? {
          action: 'login-page',
          reason: `页面上还有 ${probe.visible ?? '?'} 个可见密码框（没登录，不存）`,
        }
      : evidence.loggedIn !== true
        ? {
            action: evidence.kind === 'login-url' ? 'login-url' : 'no-evidence',
            reason: evidence.reason,
          }
        : null
    if (blocked !== null) {
      // 0.12.2：**磁盘上有好快照、当前页却没登录** → 先把它写回（每站每进程最多 1 次）。
      // 不写回的话，"客户端自己恢复出来的页面"永远等不到宿主那条恢复路径（起因见文件头）。
      const restored = await tryRestoreSnapshot({
        hub,
        dshHome,
        site: siteName,
        url,
        title,
        judge: loginEvidence,
        probe: function () { return probePage(hub) },
      })
      if (restored !== null) {
        state.restored.push({
          site: restored.site,
          at: new Date().toISOString(),
          action: restored.action,
          url: restored.url,
          resaved: restored.resaved?.ok === true,
        })
        if (state.restored.length > SAVED_KEEP) state.restored.splice(0, state.restored.length - SAVED_KEEP)
        if (restored.action === 'restored') {
          logger?.info?.(`webview: 已把「${restored.site}」的会话快照写回：${restored.reason}`)
          // 0.12.3：写回成功后的那一次"立刻重存"是**唯一**绕过 5 分钟冷却的保存；
          // 这里把它记进 saved[] 与 perSite（所以紧接着的普通 tick 照旧被冷却挡住）。
          if (restored.resaved?.ok === true) {
            state.perSite.set(restored.site, Date.now())
            state.saved.push({
              site: restored.site,
              at: String(restored.resaved.savedAt ?? new Date().toISOString()),
              cookieCount: Number(restored.resaved.cookieCount ?? 0),
              storageCount: Number(restored.resaved.storageCount ?? 0),
              evidence: 'restored-resave',
            })
            if (state.saved.length > SAVED_KEEP) state.saved.splice(0, state.saved.length - SAVED_KEEP)
          }
        }
        return restored
      }
      return { action: blocked.action, site: siteName, url, title, reason: blocked.reason }
    }

    // 5. 同一个站点 5 分钟最多一次（**先判再抓**；记账在抓取之前，失败也算一次）
    const lastAt = state.perSite.get(siteName) ?? 0
    if (Date.now() - lastAt < AUTOSAVE_SITE_COOLDOWN_MS) {
      return {
        action: 'cooldown',
        site: siteName,
        url,
        title,
        reason: `「${siteName}」${Math.round((AUTOSAVE_SITE_COOLDOWN_MS - (Date.now() - lastAt)) / 1000)} 秒后才允许再自动存一次`,
      }
    }
    state.perSite.set(siteName, Date.now())

    // 6. 抓 + 存（复用 captureSession / saveSession；本文件**不自己写文件**）
    const captured = await captureSession({ hub, waitMs: CAPTURE_WAIT_MS })
    if (captured.ok !== true) {
      state.failures += 1
      return { action: 'capture-failed', site: siteName, url, title, reason: captured.reason || '抓取失败（不重试，5 分钟后再说）' }
    }
    // 抓的时候页面跳走了：这份内容已经不是判定时那个站的页面，丢掉
    if (asText(captured.host) !== asText(probe.host)) {
      return {
        action: 'host-moved',
        site: siteName,
        url,
        title,
        reason: `抓取期间页面从 ${probe.host} 跳到了 ${captured.host || '(未知)'}：这一份不写`,
      }
    }
    if (captured.cookieCount === 0 && captured.storageCount === 0) {
      return { action: 'empty-capture', site: siteName, url, title, reason: '页面上没有可读的 cookie 与 localStorage（全是 httpOnly 或本来就是空）' }
    }

    const saved = await saveSession(siteName, captured, dshHome)
    if (saved.ok !== true) {
      state.failures += 1
      return { action: 'save-failed', site: siteName, url, title, reason: saved.reason || '写不进 sessions.json' }
    }
    // 0.16.1：刚登录成功（20 秒内）就顺手把**含 httpOnly 的整罐**导一份——只靠 60 秒节拍的话，
    // 人工登录完马上重启，新会话 cookie 可能还没落盘（快照只有 non-httpOnly，救不回来）。导出失败不影响快照。
    void exportCookies({ dshHome, logger }).catch(function () { /* 不影响会话快照结论 */ })
    const record = {
      site: siteName,
      at: saved.savedAt,
      cookieCount: Number(saved.cookieCount ?? 0),
      storageCount: Number(saved.storageCount ?? 0),
      evidence: evidence.kind,
    }
    state.saved.push(record)
    if (state.saved.length > SAVED_KEEP) state.saved.splice(0, state.saved.length - SAVED_KEEP)
    logger?.info?.(`webview: 会话已自动保存「${siteName}」：cookie ${record.cookieCount} 条 / storage ${record.storageCount} 项（凭据：${evidence.kind}）`)
    return {
      action: 'saved',
      site: siteName,
      url,
      title,
      savedAt: record.at,
      reason: `cookie ${record.cookieCount} 条 / storage ${record.storageCount} 项`,
    }
  }

  async function runTick() {
    state.timer = null
    if (state.stoppedReason !== '') return
    if (state.running) {
      // 上一轮还没跑完（抓取最长 20 秒）：这一轮直接跳过，绝不叠着跑
      schedule()
      return
    }
    state.running = true
    state.ticks += 1
    const began = Date.now()
    let verdict
    try {
      verdict = await evaluate()
    } catch (error) {
      // 自动保存自己的错误**不许**把插件或页面带下水：记一笔、下一轮再试
      state.failures += 1
      verdict = { action: 'error', reason: `这一轮出错：${error?.message ?? error}` }
    } finally {
      state.running = false
    }
    const record = {
      n: state.ticks,
      at: new Date().toISOString(),
      ms: Date.now() - began,
      action: String(verdict?.action ?? 'unknown'),
      site: verdict?.site ?? '',
      url: verdict?.url ?? '',
      reason: String(verdict?.reason ?? ''),
    }
    state.recent.unshift(record)
    if (state.recent.length > STATUS_TICKS) state.recent.length = STATUS_TICKS
    state.lastTick = record
    // 打 `debug`：20 秒一条的节拍不该灌满正常日志
    logger?.debug?.(`webview: 自动保存 tick #${record.n}（${record.ms} 毫秒）：${record.action}${record.site ? `｜站点「${record.site}」` : ''}${record.reason ? `｜${record.reason}` : ''}`)
    await writeStatus()
    schedule()
  }

  return {
    /** 启动：先落一次"我起来了"，再排第一轮。 */
    start() {
      void writeStatus()
      logger?.info?.(`webview: 会话自动保存已启动（每 ${Math.round(intervalMs / 1000)} 秒看一次当前活动页；`
        + `每站 ${Math.round(AUTOSAVE_SITE_COOLDOWN_MS / 60_000)} 分钟最多存 1 次；抓取失败不重试）`)
      state.timer = setTimeout(function () { void runTick() }, FIRST_TICK_DELAY_MS)
      if (typeof state.timer?.unref === 'function') state.timer.unref()
      return status()
    },
    stop,
    status,
  }
}

/** 进程内那一份（`null` = 没在跑；`index.js` 卸载时清掉）。 */
let current = null

/**
 * 拉起自动保存。**一个进程只许一份**：已经在跑时再调只回到那一份，绝不并行两只。
 *
 * @param {{ctx: object, hub: object, dshHome?: string, intervalMs?: number}} input
 * @returns {{started: boolean, already?: boolean, status: object}}
 */
export function startSessionAutosave(input) {
  if (current !== null) return { started: false, already: true, status: current.status() }
  const autosave = createAutosave(input)
  current = autosave
  const started = autosave.start()
  return { started: true, status: started }
}

/**
 * 停掉自动保存（幂等）。插件卸载 / 禁用时由 `ctx.effect` 的清理函数调用。
 *
 * @param {string} [reason]
 */
export function stopSessionAutosave(reason = '插件卸载') {
  if (current === null) return { stopped: false, reason: '本来就没在跑' }
  const autosave = current
  current = null
  return autosave.stop(reason)
}

/** 现在那只自动保存器的状态（没在跑就是 `null`）：排障与"到底跑没跑"的自证入口。 */
export function sessionAutosaveStatus() {
  return current === null ? null : current.status()
}
