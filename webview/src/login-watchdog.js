/**
 * 自动登录看门狗（0.9.0）：**重启之后不用人碰，自己把登录做完**。
 *
 * 为什么需要它：网页视图的会话分区是**内存**的（宿主写死，插件改不了），DSH 一重启 cookie 全丢；
 * 而"从界面点站点 / 恢复上次页面"这些路径最终会不会登录，取决于客户端 intent 的时序——
 * 实测不可靠（`openSite` 那一路 0.8.1 才并到 `page_open` 同一份实现，别的路径仍有先后问题）。
 * 所以宿主这边补一只**独立的眼睛**：定时看当前活动页，一旦发现"已知站点的登录页"就自己登录。
 *
 * 一次 tick 只做五件事，**全部复用现有实现**（一条也不在这里重写）：
 *   1. `state` 命令读当前活动页（url / title / loading）；
 *   2. url 的 host 对得上站点段（`sites-store.js`）的某一条——同 host 多条时按**最近使用**选，
 *      选不出来就**不猜账号**，跳过并记一条 notice；
 *   3. 页面脚本判"有没有可见的 `input[type=password]`"（`login-form.js` 的 `PASSWORD_PROBE`，
 *      与 `page_login` / 会话恢复用的是同一段脚本）；
 *   4. 该站 `passwordConfigured === true`（还要有账号——没账号时 `loginFlow` 必然卡在"读账号"，
 *      提前说清比白烧一次尝试好）；
 *   5. 全部命中 → 抢 `login-gate.js` 的闸 → 调 `loginFlow`（与 `page_login` 同一份实现）。
 *
 * **有界，但不再"到点收工"**（0.16.0 改）：需求是**任何时候打开站点都能自动登录**，
 * 而 0.9.0 有三道会**永久**关掉它的上限——30 分钟值守窗口、每进程最多 3 次、连续失败 2 次就停。
 * 真机上那条 30 分钟窗口意味着"开机半小时后自动登录就再也不工作了"，人只会以为插件坏了。
 * 现在改成**按站点**的有界退避（每个站各自计数，谁也不连累谁）：
 *   - 同一个站点**成功登录之后 5 分钟内不再动它**（`WATCHDOG_SITE_COOLDOWN_MS`）；
 *   - 同一个站点**连续失败 3 次**就进 10 分钟退避（`WATCHDOG_SITE_BACKOFF_MS`），到点自动重试；
 *   - "要人接手"（验证码 / 扫码 / 二次验证）**不算失败**：给一次冷却 + 一条提示，绝不因此停掉整个看门狗。
 *
 * 让路：客户端发起的登录意图、`page_login`、打开站点时的会话恢复，谁正在跑都**共用同一把闸**
 * （`loginInFlight()`）——看门狗看到就跳过这一轮，绝不抢同一个页面。
 *
 * 节拍：前 90 秒每 **5 秒**一次（"刚重启完、人正要点开站点"的窗口），之后降到 15 秒一次。
 *
 * 可观测性：每一次 tick 的结论都落在 `<DSH_HOME>/webview/watchdog.json`（原子写，留最近 8 条），
 * 同时按 `ctx.logger` 记一行。运行时数据一律放 `<DSH_HOME>`，不进工作区。
 *
 * 生命周期：`startLoginWatchdog` 只在**进程内**留一份；`index.js` 用 `ctx.effect` 包住，
 * 插件卸载 / 禁用时把定时器清掉（`stopLoginWatchdog`），不会留下一个自己还会动手的孤儿。
 */
import { mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { maybeAutofill } from './autofill.js'
import { parseUrl, pickSite } from './watchdog-pick.js'
import { maybePromptCredentialSave, credentialPromptLine } from './credential-prompt.js'
import { resolveDshHome } from './home.js'
import { readLibrary } from './library.js'
import { PASSWORD_PROBE } from './login-form.js'
import { beginLogin, endLogin, loginInFlight } from './login-gate.js'
import { loginFlow, pushNotice } from './login.js'
import { jsonSafe, runPageCommand } from './runner.js'
import { captureAfterLogin } from './session-resume.js'
import { readSitesStore, sitePasswordConfigured } from './sites-store.js'
import { LIBRARY_DIR } from './store.js'

/** 前 90 秒的节拍：重启之后那几分钟才是"人正要点开站点"的窗口。 */
export const WATCHDOG_FAST_INTERVAL_MS = 5_000
/** "更勤"只持续这么久，之后降频——否则一天下来就是两万次 `state` 命令。 */
export const WATCHDOG_FAST_WINDOW_MS = 90_000
/** 降频之后的节拍。 */
export const WATCHDOG_SLOW_INTERVAL_MS = 15_000
/**
 * 值守窗口的上限：**0 = 不设上限**（0.16.0 起默认常驻）。
 * 留这个常量是给"想临时关一会儿又不想改设置"的场合用；`> 0` 时才生效。
 */
export const WATCHDOG_TTL_MS = 0
/** 同一个站点两次自动登录之间的最小间隔。 */
export const WATCHDOG_SITE_COOLDOWN_MS = 5 * 60_000
/** 同一个站点连续失败几次就进退避。 */
export const WATCHDOG_SITE_MAX_FAILURES = 3
/** 退避多久（到点自动再试，不需要人重启插件）。 */
export const WATCHDOG_SITE_BACKOFF_MS = 10 * 60_000
/** 读 `state` 的等待上限（它不碰网络，正常几十毫秒）。 */
const STATE_WAIT_MS = 6_000
/** 探密码框的等待上限。 */
const PROBE_WAIT_MS = 8_000
/** 同一条"不猜账号"的提示，隔多久才再推一次（否则每 5 秒刷一条）。 */
const NOTICE_SAME_REASON_MS = 5 * 60_000
/** 状态文件里留最近几条 tick。 */
const STATUS_TICKS = 8

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 状态文件的路径：与 `library.json` 同一个目录。 */
export function watchdogStatusFile(dshHome = resolveDshHome()) {
  return path.join(dshHome, LIBRARY_DIR, 'watchdog.json')
}

/** 探一次"页面上还有没有可见密码框"。读不到回 `visible: null`（**不是 0**：别把未知当已登录）。 */
async function probePassword(hub) {
  const outcome = await runPageCommand(hub, 'eval', { code: PASSWORD_PROBE }, PROBE_WAIT_MS)
  if (outcome.failed === true) return { visible: null, all: null, url: '', reason: outcome.summary }
  const value = outcome.value?.value
  const visible = Number(value?.visible)
  return {
    visible: Number.isFinite(visible) ? visible : null,
    all: Number.isFinite(Number(value?.all)) ? Number(value.all) : null,
    url: String(value?.url ?? ''),
    reason: '',
  }
}

/**
 * 造一只看门狗。**不要直接调它**：进程内只许一份，用 `startLoginWatchdog` 拿。
 *
 * @param {{ctx: object, hub: object, dshHome?: string}} input
 */
function createWatchdog(input) {
  const hub = input?.hub
  const ctx = input?.ctx
  const dshHome = input?.dshHome ?? resolveDshHome()
  const logger = ctx?.logger
  const statusFile = watchdogStatusFile(dshHome)

  const state = {
    startedAt: Date.now(),
    startedIso: new Date().toISOString(),
    stoppedReason: '',
    stoppedAt: '',
    timer: null,
    /// 正在跑一轮（`state` / `loginFlow` 都算）：防止定时器与上一轮叠在一起
    running: false,
    ticks: 0,
    intervalMs: WATCHDOG_FAST_INTERVAL_MS,
    /// 每一次自动登录尝试：`{site, at, ok, reason, ms}`
    attempts: [],
    consecutiveFailures: 0,
    /// 站点名 → 上次自动登录的时间戳（毫秒）
    perSite: new Map(),
    /// 站点名 → 连续失败次数（进/退避都按站算，一个站坏了不连累别的站）
    siteFailures: new Map(),
    /// 站点名 → 退避到什么时候（毫秒时间戳）；过了就自动再试
    siteBackoff: new Map(),
    /// 提示去重：key → 上次推的时间戳
    notices: new Map(),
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
      intervalMs: state.intervalMs,
      attempts: state.attempts.map(function (entry) { return { ...entry } }),
      consecutiveFailures: state.consecutiveFailures,
      sites: [...state.perSite.entries()].map(function ([name, at]) {
        return { name, lastAttemptAt: new Date(at).toISOString() }
      }),
      // 0.16.0：按站点的失败计数与退避（排障时"为什么这个站不自动登录了"先看这两项）
      siteFailures: [...state.siteFailures.entries()].map(function ([name, count]) {
        return { name, count }
      }),
      siteBackoff: [...state.siteBackoff.entries()]
        .filter(function ([, at]) { return at > Date.now() })
        .map(function ([name, at]) { return { name, until: new Date(at).toISOString() } }),
      lastTick: state.lastTick === null ? null : { ...state.lastTick },
      recent: state.recent.map(function (entry) { return { ...entry } }),
      statusFile,
    }
  }

  /** 落盘（原子写、尽力而为）：写不进去只记一行日志，**绝不**因此停掉看门狗。 */
  async function writeStatus() {
    const payload = { version: 1, updatedAt: new Date().toISOString(), ...jsonSafe(status()) }
    // 临时文件名带随机后缀：同一进程里若有两个实例（HMR 重载会把模块再求值一次），
    // 它们曾经共用 `<file>.<pid>.tmp` —— 一个写一个 rename，落出来的就是"半份 JSON + 尾巴"。
    // 2026-12-21 真机上 `watchdog.json` 因此坏过两次（读的人以为整个插件挂了）。
    const tmp = `${statusFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      await mkdir(path.dirname(statusFile), { recursive: true })
      await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      await rename(tmp, statusFile)
    } catch (error) {
      logger?.warn?.(`webview: 看门狗状态写不进 ${statusFile}（${error?.code ?? 'unknown'}）：${error?.message ?? error}`)
    }
  }

  function logTick(record) {
    const tail = record.site ? `｜站点「${record.site}」` : ''
    const reason = record.reason ? `｜${record.reason}` : ''
    // 打 `debug`：5 秒一条的节拍不该灌满正常日志；排查时把日志级别调上去就能看见
    logger?.debug?.(`webview: 看门狗 tick #${record.n}（第 ${Math.round(record.elapsedMs / 1000)} 秒，${record.ms} 毫秒）：${record.action}${tail}${reason}`)
  }

  /** 同一条提示别每轮都推：`NOTICE_SAME_REASON_MS` 内只推一次。 */
  function noticeOnce(key, text, kind = 'info') {
    const now = Date.now()
    const at = state.notices.get(key) ?? 0
    if (now - at < NOTICE_SAME_REASON_MS) return false
    state.notices.set(key, now)
    void pushNotice(hub, text, kind)
    return true
  }

  function intervalFor() {
    return Date.now() - state.startedAt < WATCHDOG_FAST_WINDOW_MS
      ? WATCHDOG_FAST_INTERVAL_MS
      : WATCHDOG_SLOW_INTERVAL_MS
  }

  function schedule() {
    if (state.stoppedReason !== '') return
    state.intervalMs = intervalFor()
    state.timer = setTimeout(function () { void runTick() }, state.intervalMs)
    // `unref`：看门狗的定时器不该让宿主进程"因为还挂着它"而退不掉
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
    logger?.info?.(`webview: 自动登录看门狗已停（${state.stoppedReason}），共 ${state.ticks} 轮、自动登录 ${state.attempts.length} 次`)
    return { stopped: true, reason: state.stoppedReason, ticks: state.ticks, attempts: state.attempts.length }
  }

  /** 停 + 给人一句话（成功失败都要有回音，别让它无声地消失）。 */
  function halt(reason, text, kind = 'info') {
    if (text) void pushNotice(hub, text, kind)
    return { action: 'stopped', reason, ...stop(reason) }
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
    // 有人正在登录（客户端意图 / page_login / 会话恢复）：**让路**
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
    if (pageState.loading === true) return { action: 'loading', reason: `${url} 还在加载`, url, title }

    // 2. host → 站点（同 host 多条时按最近使用选，选不出就不猜）
    const store = await readSitesStore(dshHome)
    const library = await readLibrary(dshHome)
    const picked = pickSite(store.sites, library.history, url)
    if (!picked.site) {
      // 只有"同 host 多条但选不出"才值得告诉人；"站点里没有这个 host"是常态，不打扰
      if (picked.candidates > 1) {
        noticeOnce(`pick:${parseUrl(url)?.host ?? url}`, `自动登录没做：${picked.reason}`, 'error')
      }
      return { action: 'no-site', reason: picked.reason, url }
    }
    const site = picked.site
    const siteName = site.name

    // 3. 页面上有没有可见密码框（没有 = 已经是登录态，这正是我们要的结果）
    //    这一步放在"5 分钟冷却"**之前**：登录成功之后页面本来就没有登录框了，
    //    先探一次才能让状态文件说"已是登录态"，而不是含混的"冷却中"。
    const probe = await probePassword(hub)
    if (probe.visible === null) return { action: 'probe-failed', site: siteName, url, title, reason: probe.reason }
    if (probe.visible === 0) return { action: 'no-login-form', site: siteName, url, title, reason: '页面上没有可见密码框（已是登录态）' }
    // 探针回来的地址若已经换了个 host（页面正在跳），这一轮作废，别拿旧判断往新页面填
    const probedUrl = probe.url ? parseUrl(probe.url) : null
    if (probedUrl !== null && parseUrl(url) !== null && probedUrl.host !== parseUrl(url).host) {
      return { action: 'race', site: siteName, url: probe.url, reason: '探测期间页面跳到了别的 host，这一轮不填' }
    }

    // 3.5 0.14.0：先试「密码本式自动填充」——**只调用** `autofill.js`，不在这里复制任何页面语义。
    //     站点档位是 off → 这个站不许插件碰登录，这一轮到此为止；
    //     fill（默认）→ 填好就收，**不提交**（只有 submit 档才自动点击登录按钮）；
    //     submit → `maybeAutofill` 自己会点登录（走 login-gate + loginFlow），这里只写结论。
    const autofill = await maybeAutofill({ ctx, hub, url, dshHome, via: 'watchdog', submit: site.autofill === 'submit' })
    if (autofill?.mode === 'off') {
      return { action: 'autofill-off', site: siteName, url, title, reason: '这个站设了 autofill:"off"：不注入、不填充、也不自动登录' }
    }
    if (autofill?.submitted === true) {
      return { action: 'autofill-submit', site: siteName, url: autofill.url || url, title, reason: asText(autofill.reason) }
    }
    if (autofill?.mode === 'fill' && autofill?.attempted === true) {
      return { action: 'autofill-filled', site: siteName, url: autofill.url || url, title, reason: asText(autofill.reason) }
    }

    // 4. 按站点的冷却 / 退避（**只拦真有登录框的那种页面**）
    //    0.16.0：这里以前只有"5 分钟冷却"，失败则由全局计数器在两次之后**永久停掉整只看门狗**。
    //    现在冷却与失败都按站算：一个站进验证码了，不影响另一个站正常自动登录。
    const backoffUntil = state.siteBackoff.get(siteName) ?? 0
    if (Date.now() < backoffUntil) {
      return {
        action: 'backoff',
        site: siteName,
        url,
        title,
        reason: `「${siteName}」连续失败后正在退避，${Math.round((backoffUntil - Date.now()) / 1000)} 秒后再试`,
      }
    }
    const lastAt = state.perSite.get(siteName) ?? 0
    if (Date.now() - lastAt < WATCHDOG_SITE_COOLDOWN_MS) {
      return {
        action: 'cooldown',
        site: siteName,
        url,
        title,
        reason: `「${siteName}」${Math.round((WATCHDOG_SITE_COOLDOWN_MS - (Date.now() - lastAt)) / 1000)} 秒后才允许再自动登录一次`,
      }
    }

    // 5. 该站存了密码吗 / 有账号吗
    const configured = await sitePasswordConfigured(ctx, siteName)
    if (configured.unavailable === true) {
      return { action: 'no-credentials', site: siteName, url, reason: '宿主没有 credentials 服务，密码读不出来（看门狗不能瞎填）' }
    }
    if (configured.error) return { action: 'secret-error', site: siteName, url, reason: `凭据服务读取出错：${configured.error}` }
    if (configured.configured !== true) {
      return { action: 'no-password', site: siteName, url, reason: `「${siteName}」没存密码（page_site_password 存一次才能自动登录）` }
    }
    if (asText(site.username) === '') {
      noticeOnce(`user:${siteName}`, `自动登录没做：「${siteName}」没存账号（page_site_edit 加一条并带上 username）`, 'error')
      return { action: 'no-username', site: siteName, url, reason: `「${siteName}」没存账号：看门狗不猜账号` }
    }

    // 6. 抢闸 → 真正登录（与 page_login 同一份实现）
    const taken = beginLogin(siteName, 'watchdog')
    if (taken.ok !== true) {
      return {
        action: 'yield-gate',
        site: siteName,
        url,
        reason: `另一段登录抢先了（「${taken.holder.site}」，来源 ${taken.holder.source}）`,
      }
    }
    const began = Date.now()
    // **先记账再跑**：就算 `loginFlow` 抛异常，这次尝试也已经计入上限（否则异常能把上限绕过去）
    const attempt = { site: siteName, at: new Date().toISOString(), ok: false, reason: '进行中', ms: 0 }
    state.attempts.push(attempt)
    state.perSite.set(siteName, Date.now())

    let result
    try {
      result = await loginFlow({ site: siteName, submit: true }, ctx, hub, dshHome)
      if (result?.ok === true) {
        // 登录成功顺手存一份会话快照（与 page_login / 客户端意图一致）；存不上不影响结论
        const saved = await captureAfterLogin(hub, result.site || siteName, dshHome)
        attempt.session = saved?.ok === true
          ? `已存（cookie ${Number(saved.cookieCount ?? 0)} 条 / storage ${Number(saved.storageCount ?? 0)} 项）`
          : `没存成（${saved?.reason ?? '未知原因'}）`
      }
    } catch (error) {
      result = { ok: false, summary: `登录流程异常：${error?.message ?? error}`, reason: String(error?.message ?? error) }
    } finally {
      endLogin(taken.ticket)
    }

    const ok = result?.ok === true
    attempt.ok = ok
    attempt.ms = Date.now() - began
    attempt.reason = ok ? '' : asText(result?.reason) || asText(result?.summary) || '（登录流程没给原因）'
    attempt.url = asText(result?.url)
    attempt.title = asText(result?.title)

    const needsHuman = asText(result?.needsHuman)
    if (ok) {
      state.consecutiveFailures = 0
      state.siteFailures.delete(siteName)
      state.siteBackoff.delete(siteName)
      void pushNotice(hub, `自动登录成功：${siteName} → ${attempt.url || '(地址未变)'}${attempt.title ? `｜${attempt.title}` : ''}`, 'info')
      return { action: 'login-ok', site: siteName, url: attempt.url || url, title: attempt.title, reason: '' }
    }

    // 0.16.0：「要人接手」不是失败（验证码 / 扫码 / 二次验证由人决定什么时候做）。
    // 冷却一次、推一条说清"卡在哪、怎么让我下次自己做"，但**不记失败、不进退避、更不停看门狗**。
    if (needsHuman) {
      // 冷却与普通登录同一档（同站 5 分钟），提示靠 `noticeOnce` 去重：不反复刷、也不反复重填
      state.perSite.set(siteName, Date.now())
      noticeOnce(`handoff:${siteName}:${needsHuman}`, `自动登录停在「${attempt.reason}」：需要人接手（${needsHuman}）；`
        + `处理完可以直接用 page_login，或就这么开着——登录态会被 cookie 仓库存下来`, 'info')
      attempt.needsHuman = needsHuman
      return {
        action: 'login-handoff',
        site: siteName,
        url: attempt.url || url,
        title: attempt.title,
        needsHuman,
        reason: attempt.reason,
      }
    }

    // 真失败：按站计数；到 3 次进 10 分钟退避（到点自动再试，不永久停）
    state.consecutiveFailures += 1
    const failures = (state.siteFailures.get(siteName) ?? 0) + 1
    state.siteFailures.set(siteName, failures)
    if (failures >= WATCHDOG_SITE_MAX_FAILURES) {
      state.siteFailures.delete(siteName)
      state.siteBackoff.set(siteName, Date.now() + WATCHDOG_SITE_BACKOFF_MS)
      void pushNotice(hub, `自动登录没成功：${attempt.reason}（「${siteName}」已连续失败 ${failures} 次，`
        + `${Math.round(WATCHDOG_SITE_BACKOFF_MS / 60_000)} 分钟后自动再试；手动登录用 page_login，`
        + '或 page_show 把页面摆到眼前接手验证码 / 扫码）', 'error')
      return {
        action: 'login-failed',
        site: siteName,
        url: attempt.url || url,
        title: attempt.title,
        consecutiveFailures: failures,
        backoffMs: WATCHDOG_SITE_BACKOFF_MS,
        reason: attempt.reason,
      }
    }
    void pushNotice(hub, `自动登录没成功：${attempt.reason}（「${siteName}」第 ${failures} 次；`
      + `${WATCHDOG_SITE_MAX_FAILURES - failures} 次之后会退避 ${Math.round(WATCHDOG_SITE_BACKOFF_MS / 60_000)} 分钟）`, 'error')
    return {
      action: 'login-failed',
      site: siteName,
      url: attempt.url || url,
      consecutiveFailures: failures,
      reason: attempt.reason,
    }
  }

  /** 跑一轮：先把上限判掉，再判断页面（判完立刻落盘，验证时随时能看见"现在在干什么"）。 */
  async function tick() {
    const elapsed = Date.now() - state.startedAt
    // 0.16.0：值守窗口默认 `0` = **常驻**（需求是任何时候打开站点都能自动登录）。
    // 只有显式把 `WATCHDOG_TTL_MS` 改成正数时才到点收工。
    if (WATCHDOG_TTL_MS > 0 && elapsed >= WATCHDOG_TTL_MS) {
      halt(
        `值守 ${Math.round(WATCHDOG_TTL_MS / 60_000)} 分钟到了`,
        `自动登录看门狗收工：已经盯了 ${Math.round(WATCHDOG_TTL_MS / 60_000)} 分钟（WATCHDOG_TTL_MS > 0 时的行为）`,
        'info',
      )
      return { action: 'stopped', reason: '值守窗口到了' }
    }
    return evaluate()
  }

  async function runTick() {
    state.timer = null
    if (state.stoppedReason !== '') return
    if (state.running) {
      // 上一轮还没跑完（`loginFlow` 最长 60 秒）：这一轮直接跳过，绝不叠着跑
      schedule()
      return
    }
    state.running = true
    state.ticks += 1
    const began = Date.now()
    let verdict
    // 0.14.1：**登录成功后问一句"是否保存这个站的账号密码"**。只调用 `credential-prompt.js`，
    // 不参与这里的任何判断（它自己看当前页、自己记账、自己回收答案）：出任何问题都只记一行，
    // 绝不连累看门狗主流程——这条链路的价值是"顺手"，不是"关键路径"。
    try {
      const savePrompt = await maybePromptCredentialSave({ ctx, hub, dshHome, via: 'watchdog' })
      const line = credentialPromptLine(savePrompt)
      if (line) logger?.info?.(`webview: ${line}`)
    } catch (error) {
      logger?.warn?.(`webview: 保存账号密码提示这一段出错（不影响看门狗）：${error?.message ?? error}`)
    }
    try {
      verdict = await tick()
    } catch (error) {
      // 看门狗自己的错误**不许**把插件或页面带下水：记一行、下一轮再试
      verdict = { action: 'error', reason: `这一轮出错：${error?.message ?? error}` }
    } finally {
      state.running = false
    }
    const record = {
      n: state.ticks,
      at: new Date().toISOString(),
      elapsedMs: began - state.startedAt,
      ms: Date.now() - began,
      action: String(verdict?.action ?? 'unknown'),
      site: verdict?.site ?? '',
      url: verdict?.url ?? '',
      title: verdict?.title ?? '',
      reason: String(verdict?.reason ?? ''),
    }
    state.recent.unshift(record)
    if (state.recent.length > STATUS_TICKS) state.recent.length = STATUS_TICKS
    state.lastTick = record
    logTick(record)
    await writeStatus()
    schedule()
  }

  return {
    /** 启动：先落一次"我起来了"，再排第一轮（给客户端 2 秒挂上长轮询）。 */
    start() {
      void writeStatus()
      logger?.info?.(`webview: 自动登录看门狗已启动（前 ${Math.round(WATCHDOG_FAST_WINDOW_MS / 1000)} 秒每 ${WATCHDOG_FAST_INTERVAL_MS / 1000} 秒一次，`
        + `之后每 ${WATCHDOG_SLOW_INTERVAL_MS / 1000} 秒；每站 ${Math.round(WATCHDOG_SITE_COOLDOWN_MS / 60_000)} 分钟最多 1 次、`
        + `连续失败 ${WATCHDOG_SITE_MAX_FAILURES} 次退避 ${Math.round(WATCHDOG_SITE_BACKOFF_MS / 60_000)} 分钟；常驻不设值守窗口）`)
      state.timer = setTimeout(function () { void runTick() }, 2_000)
      if (typeof state.timer?.unref === 'function') state.timer.unref()
      return status()
    },
    stop,
    status,
  }
}

/**
 * 进程内那一份。**放在 `globalThis` 上而不是模块作用域**（0.16.0 改）：
 * 插件的 `src/*.js` 在 HMR 重载时会被重新求值，模块级的 `let current` 会跟着重置成 `null`，
 * 于是"新起一只"而旧那只的定时器还活着——真机上同时跑了两只（`watchdog.json` 被两个写者
 * 写坏、自动登录也可能被提交两次）。`Symbol.for` 的键在同一进程里是同一个槽，重载不丢。
 */
const SINGLETON_KEY = Symbol.for('dsh.webview.loginWatchdog.instance')

/**
 * 拉起看门狗。**一个进程只许一份**：已经在跑时再调只回到那一份，绝不并行两只。
 *
 * @param {{ctx: object, hub: object, dshHome?: string}} input
 * @returns {{started: boolean, already?: boolean, status: object}}
 */
export function startLoginWatchdog(input) {
  const existing = globalThis[SINGLETON_KEY]
  if (existing && existing.alive) return { started: false, already: true, status: existing.status() }
  const watchdog = createWatchdog(input)
  const holder = {
    alive: true,
    status: () => watchdog.status(),
    stop: (reason) => watchdog.stop(reason),
  }
  globalThis[SINGLETON_KEY] = holder
  // 看门狗自己停掉（卸载 / 禁用 / 显式 stop）时把槽让出来，下次才能重新拉起
  const originalStop = watchdog.stop
  watchdog.stop = function (reason) {
    const result = originalStop(reason)
    holder.alive = false
    if (globalThis[SINGLETON_KEY] === holder) delete globalThis[SINGLETON_KEY]
    return result
  }
  const started = watchdog.start()
  return { started: true, status: started }
}

/**
 * 停掉看门狗（幂等）。插件卸载 / 禁用时由 `ctx.effect` 的清理函数调用。
 *
 * @param {string} [reason]
 */
export function stopLoginWatchdog(reason = '插件卸载') {
  const holder = globalThis[SINGLETON_KEY]
  if (!holder || !holder.alive) return { stopped: false, reason: '本来就没在跑' }
  holder.alive = false
  delete globalThis[SINGLETON_KEY]
  return holder.stop(reason)
}

/** 现在那只看门狗的状态（没在跑就是 `null`）：排障与"到底跑没跑"的自证入口。 */
export function watchdogStatus() {
  const holder = globalThis[SINGLETON_KEY]
  return holder && holder.alive ? holder.status() : null
}
