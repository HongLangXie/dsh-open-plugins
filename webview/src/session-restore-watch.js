/**
 * 会话**写回**（0.12.2）：磁盘上的快照自己像"登录态"、而当前页已经不是，就把它写回去。
 *
 * 为什么要有这一份（2026-11-16 真机事故）：`<DSH_HOME>/webview/sessions.json` 里 deepseek 那条快照
 * 是好的（storage 28 项、`userToken` 92 字符、`__appKit_userInfo` 解包后有 `id`），但宿主重启后
 * 页面停在 `https://chat.deepseek.com/sign_in`，`autosave.json` 的 tick 只记了一笔
 * "`__appKit_userInfo` 解包后没有用户标识 → 未登录；userToken 长度 30"。
 * 原因是**恢复那条路径只在 `page_open` / 站点意图时才跑**（`session-resume.js`），而重启后这一页
 * 是**客户端自己**恢复出来的，绕过了宿主——于是"快照在磁盘上，没人写回"。
 * `session-autosave.js` 每 20 秒就在看当前页，"判定未登录"的那一处正好是写回该待的地方。
 *
 * 三条硬约定：
 *   1. **有界**：每站**每进程最多写回 1 次**（`restoredThisRun`，**失败也不再重试**）；
 *      写回之后等页面加载出来再判一次，仍是未登录就只记一笔 `restore-ineffective`，
 *      不反复刷页面（刷页面会打断人，也会和看门狗 / 登录闸打架）；
 *   1b. **不认"一眼登录"**：刷新后"已登录"必须连续稳 8 秒才算数（`RESTORED_STABLE_MS`）。
 *      DeepSeek 实测：写回后登录页先按 localStorage 画出登录态，再被它自己的鉴权否掉——
 *      只探一次就会把这种**瞬态**记成 `restored`，那是假成功；
 *   2. **只认"快照自己像登录态"**：判定复用 `session-autosave.js` 的 `loginEvidence` 口径
 *      （`__appKit_userInfo` 解包后有用户标识，或它认得的那几条证据；**只有 `userToken` 不算**——
 *      登录页自己也会生成一个 30 字符的 token，那正是 0.12.1 修掉的那个误判）；
 *   3. **不自己实现写回**：cookie / storage / 整页刷新全部走 `session-snapshot.js` 的
 *      `restoreSession()`；本文件只回答"要不要写、写一次、写完之后怎么验"。
 *
 * 判据**注入**：`judge`（`loginEvidence`）与 `probe`（探一次页面事实）由调用方传进来——
 * 这样这里不用反向 import `session-autosave.js`。两个文件互相 import 也能跑，但那样
 * "谁的常量先生效"就变成只能靠运气的东西；宁可多传两个参数。
 *
 * 结论的几种 action（都会写进 `autosave.json` 的 `recent[]`，一眼看出走到哪一步）：
 *   - `restored`：写回成功，刷新后页面**自证**已登录；
 *   - `restore-ineffective`：写回动作做了，刷新后**仍是未登录**（快照救不了这一站，如实记）；
 *   - `restore-unverified`：写了回，但刷新后**读不到**页面事实——不冒充成功也不冒充失败；
 *   - `restore-failed`：`restoreSession` 自己报错（没有通道 / host 不一致 / 写不进去…），附原文。
 *
 * 0.12.3 两处返工（都来自真机实测）：
 *   1. **写回后导航到站点根**：`restoreSession` 不再只刷新当前地址（那往往是 `/sign_in`），
 *      而是导航到 `origin + '/'`，让 SPA 走"已登录"分支——细节与理由见 `session-snapshot.js`；
 *   2. **判成功之后立刻重存一次快照**（`resaveNow`，见 `session-snapshot.js` /
 *      `session-store.js`）：站点在写回后可能已经换发新 token，把这一份存回去，下一轮用的
 *      才不是越来越旧的凭证。只在这个"刚写回成功"的时机调**一次**——`restoredThisRun`
 *      已经保证每站每进程只走这条路，所以重复调用不可能发生（幂等靠调用点）。
 */

import { captureSession, restoreSession } from './session-snapshot.js'
import { readSession, saveSession } from './session-store.js'

/** 刷新之后最多观察多久（客户端 `open` 已等过整页加载，这里再给一拍：有的站点刷新后还要跑自己的鉴权）。 */
const RECHECK_BUDGET_MS = 22_000
/** 写回成功后"立刻重存"那一次的抓取上限（与 `session-autosave.js` 的节拍同口径，别再给 30 秒）。 */
const RESAVE_WAIT_MS = 20_000
/**
 * "已登录"必须**稳这么久**才算数。
 *
 * 真机教训（2026-11-16，DeepSeek）：写回 + 刷新之后，登录页会先按 localStorage 里的
 * `__appKit_userInfo` 画出登录态（第一次探针就命中 `appkit-identity`），然后它自己的鉴权回来、
 * 把用户标识清掉，页面回到"未登录 + 30 字符 userToken"。**只看第一眼就是假成功**——
 * 于是这里要求"已登录"连续成立 `RESTORED_STABLE_MS`，中间只要读到一次"未登录"就重新计时。
 */
const RESTORED_STABLE_MS = 8_000
/** "再判一次"的间隔。 */
const RECHECK_POLL_MS = 1_000
/**
 * 与 `session-autosave.js` 的 `LOGIN_TOKEN_KEY` / `APP_USER_INFO_KEY` **逐字同名**。
 * 为什么不 import：见文件头"判据注入"那段（两个文件互相 import 时，常量初始化顺序是运气）。
 * 改键名时两处一起改——它们指的是同一个东西，各写一套才是真正会分叉的地方。
 */
const TOKEN_KEY = 'userToken'
const APP_KEY = '__appKit_userInfo'
/** `__appKit_userInfo` 里算"有用户标识"的字段（与页面脚本逐字同口径）。 */
const IDENTITY_FIELDS = ['id', 'userId', 'uid', 'email', 'name']

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 只认 http/https：`about:blank` / `file:` 上写 cookie 没有意义，也不该由这里动手。 */
function isHttpUrl(value) {
  try {
    return ['http:', 'https:'].includes(new URL(String(value ?? '')).protocol)
  } catch {
    return false
  }
}

/** 一个地址的 host（小写）；读不出来回空串（写回 / 重存都靠它判"还是不是同一站"）。 */
function hostOf(value) {
  try {
    return new URL(String(value ?? '')).host.toLowerCase()
  } catch {
    return ''
  }
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

/**
 * 把 `__appKit_userInfo` 逐层解包（最多 3 层），只回**登录标志**，不回值。
 *
 * 形状与页面脚本（`session-autosave.js` 的 `AUTOSAVE_PROBE`）逐字同口径：实测值是 JSON 字符串，
 * 外面还包一层 `{"value":{"id":""},"__version":0}`，未登录时 `id` 是空串。
 *
 * @param {unknown} raw 快照里那个键的原始字符串（没有这个键就给 `null`）
 * @returns {{present: boolean, parsed: boolean, loggedIn: boolean, identity: boolean, unwrapped: number}}
 */
export function appUserInfoFlag(raw) {
  const out = { present: raw !== null && raw !== undefined, parsed: false, loggedIn: false, identity: false, unwrapped: 0 }
  if (out.present !== true) return out
  let obj = null
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    obj = null
  }
  let depth = 0
  while (obj && typeof obj === 'object' && depth < 3 && obj.value !== undefined) {
    const next = obj.value
    if (typeof next === 'string') {
      try {
        obj = JSON.parse(next)
      } catch {
        obj = null
      }
    } else {
      obj = next
    }
    depth += 1
    out.unwrapped = depth
  }
  if (obj && typeof obj === 'object') {
    out.parsed = true
    for (const field of IDENTITY_FIELDS) {
      const value = obj[field]
      if (value !== undefined && value !== null && value !== false && String(value).trim() !== '') {
        out.identity = true
        break
      }
    }
    if (obj.isLogin === true || obj.loggedIn === true) out.loggedIn = true
  }
  return out
}

/**
 * 把磁盘上那份快照折成 `loginEvidence` 认得的一组"页面事实"（只读，不动页面）。
 *
 * 快照里**没有 URL**（只有 host），所以 `loginUrl` 一律 `false`：登录页那条启发式是用来看
 * "当前页是不是登录页"的，而这份快照本来就是当时那个页面上抓下来的东西，拿它自己判自己没意义。
 *
 * @param {{host?: string, cookie?: string, storage?: Record<string,string>}} snapshot
 * @returns {object} 与 `session-autosave.js` 的 `probePage` 同形状
 */
export function snapshotProbe(snapshot) {
  const storage = snapshot?.storage && typeof snapshot.storage === 'object' ? snapshot.storage : {}
  const hasToken = Object.prototype.hasOwnProperty.call(storage, TOKEN_KEY)
  const token = hasToken ? storage[TOKEN_KEY] : null
  const cookie = String(snapshot?.cookie ?? '')
  return {
    tokenPresent: hasToken,
    tokenLength: hasToken ? String(token ?? '').length : 0,
    storageCount: Object.keys(storage).length,
    cookieCount: cookie.split(';').filter(function (item) { return item.trim() !== '' }).length,
    loginUrl: false,
    url: asText(snapshot?.host),
    appUserInfo: appUserInfoFlag(Object.prototype.hasOwnProperty.call(storage, APP_KEY) ? storage[APP_KEY] : null),
  }
}

/**
 * 本进程内已写回过的站：站点名 → `{at, action}`。
 *
 * **动手之前就记**（失败也算一次）：`restoreSession` 一次要写 cookie、还要整页刷新，
 * 反复重试的代价是人在页面上的操作被打断——所以"每站每进程 1 次"是硬上限。
 * 插件卸载 / 禁用时由 `index.js` 的 `ctx.effect` 清掉（否则关掉再开，那一站就再也不写回了）。
 */
const restoredThisRun = new Map()

/** 清掉"本进程已写回"的记账（插件卸载 / 禁用时调；返回清掉几条）。 */
export function resetRestoreWatch() {
  const count = restoredThisRun.size
  restoredThisRun.clear()
  return { cleared: count }
}

/**
 * 试一次写回。**返回 `null` 就是"这次不插手"**（没快照 / 快照自己也不像登录态 / 已经写过回 /
 * 不是 http 页 / 没通道），调用方按普通 tick 记账即可——不要把 `null` 当成失败。
 *
 * @param {{hub: object, site: string, url: string, title?: string, dshHome?: string,
 *   judge: Function, probe: Function}} input
 *   `judge` = `loginEvidence`（快照与页面两侧共用同一套判据）；`probe` = 异步探一次页面事实
 * @returns {Promise<null | {action: string, site: string, url: string, title: string, reason: string,
 *   navigatedTo?: string, resaved?: object}>}
 */
export async function tryRestoreSnapshot(input) {
  const hub = input?.hub
  const site = asText(input?.site)
  const url = asText(input?.url)
  const title = asText(input?.title)
  const judge = typeof input?.judge === 'function' ? input.judge : null
  const probe = typeof input?.probe === 'function' ? input.probe : null
  if (!hub || typeof hub.enqueue !== 'function' || site === '' || judge === null || probe === null) return null
  // 这一站本进程已经写过回（成不成都不再试）
  if (restoredThisRun.has(site)) return null
  if (!isHttpUrl(url)) return null

  const found = await readSession(site, input?.dshHome)
  if (!found.snapshot) return null
  const evidence = judge(snapshotProbe(found.snapshot))
  if (evidence?.loggedIn !== true) return null

  // 记账在动手**之前**：写回失败也不重试（见上面 `restoredThisRun` 的注释）
  const began = Date.now()
  restoredThisRun.set(site, { at: new Date(began).toISOString(), action: 'pending' })

  /**
   * 刷新之后"再判一次"：页面事实说了算（`__appKit_userInfo` 有没有用户标识 / 还有没有密码框）。
   *
   * **不是只看一眼**：`loggedIn: true` 必须连续稳 `RESTORED_STABLE_MS` 才算数（见那个常量的注释），
   * 中途读到一次"未登录"就把计时清零。返回 `{loggedIn, kind, reason, samples, stableMs}`，
   * `samples` 是这一段的采样时间线（写进状态文件，出问题时能看出"是先登录后翻供"还是"一直没登录"）。
   */
  async function recheck() {
    const startedAt = Date.now()
    const samples = []
    let last = { loggedIn: null, kind: 'unreadable', reason: '刷新后一直没读到页面事实' }
    let sinceLoggedIn = 0
    while (Date.now() - startedAt < RECHECK_BUDGET_MS) {
      let seen = null
      try {
        seen = await probe()
      } catch (error) {
        last = { loggedIn: null, kind: 'probe-error', reason: String(error?.message ?? error) }
      }
      let verdict = last
      if (seen && seen.ok === true) {
        if (seen.visible === null || seen.visible > 0) {
          // 密码框还看得见 = 没登录（与 tick 主判据同一口径，0.12.1）
          verdict = { loggedIn: false, kind: 'password-box', reason: `页面上还有 ${seen.visible ?? '?'} 个可见密码框` }
        } else {
          verdict = judge({ ...seen, url: seen.url || url })
        }
      } else if (seen?.reason) {
        verdict = { loggedIn: null, kind: 'probe-failed', reason: String(seen.reason) }
      }
      const at = Math.round((Date.now() - startedAt) / 1000)
      const label = verdict.loggedIn === true
        ? `已登录(${verdict.kind})`
        : verdict.loggedIn === false ? `未登录(${verdict.kind})` : `读不到(${verdict.kind})`
      samples.push(`${at}s ${label}`)
      if (samples.length > 8) samples.splice(0, samples.length - 8)
      last = verdict
      if (verdict.loggedIn === true) {
        if (sinceLoggedIn === 0) sinceLoggedIn = Date.now()
        if (Date.now() - sinceLoggedIn >= RESTORED_STABLE_MS) {
          return { ...verdict, samples, stableMs: Date.now() - sinceLoggedIn }
        }
      } else if (verdict.loggedIn === false) {
        // 读到一次"未登录"：之前那次"已登录"翻供了，重新计时（这正是 DeepSeek 那种先画后否）
        sinceLoggedIn = 0
      }
      await sleep(RECHECK_POLL_MS)
    }
    return { ...last, samples, stableMs: 0 }
  }

  const restored = await restoreSession({ hub }, found.snapshot)
  const base = { site, url, title }

  /**
   * 写回 + 稳定成功之后**立刻重存一次快照**（0.12.3）。
   *
   * 为什么：站点在写回之后常常换发新 token（DeepSeek 尤其——写回那一刻页面上的是旧凭证，
   * 它自己跑完鉴权会把 `userToken` 换掉）。不马上存，下一轮写回用的还是更旧的那份。
   *
   * **只调一次**：只从 `restored` 分支进来，而那条路已被 `restoredThisRun` 限成
   * "每站每进程一次"——幂等靠调用点，不另设开关。重存失败**不**把 `restored` 降级成失败
   * （登录态是已经验到的事实），但结论里如实写出，不冒充存上了。
   *
   * @param {string} landedUrl 写回后落地的地址（用它和快照 host 对齐，抓取期间跳走就不写）
   * @returns {Promise<{note: string, detail: object}>}
   */
  async function resaveNow(landedUrl) {
    const captured = await captureSession({ hub, waitMs: RESAVE_WAIT_MS })
    if (captured.ok !== true) {
      return { note: `立刻重存快照没成：${captured.reason || '抓取失败'}（页面上的登录态不受影响）`, detail: { ok: false } }
    }
    const wantHost = hostOf(landedUrl) || asText(found.snapshot.host).toLowerCase()
    if (wantHost && asText(captured.host).toLowerCase() !== wantHost) {
      return { note: `立刻重存快照没成：抓取期间页面从 ${wantHost} 跳到了 ${captured.host || '(未知)'}`, detail: { ok: false } }
    }
    if (captured.cookieCount === 0 && captured.storageCount === 0) {
      return { note: '立刻重存快照没成：页面上没有可读的 cookie 与 localStorage', detail: { ok: false } }
    }
    const saved = await saveSession(site, captured, input?.dshHome)
    if (saved.ok !== true) {
      return { note: `立刻重存快照没成：${saved.reason || '写不进 sessions.json'}`, detail: { ok: false } }
    }
    const detail = {
      ok: true,
      cookieCount: Number(saved.cookieCount ?? 0),
      storageCount: Number(saved.storageCount ?? 0),
      savedAt: String(saved.savedAt ?? ''),
    }
    return { note: `已立刻重存快照（cookie ${detail.cookieCount} 条 / storage ${detail.storageCount} 项，${detail.savedAt}）`, detail }
  }

  if (restored?.ok !== true) {
    restoredThisRun.set(site, { at: new Date(began).toISOString(), action: 'restore-failed' })
    return {
      ...base,
      action: 'restore-failed',
      reason: `磁盘上有「${site}」的快照（${asText(found.snapshot.savedAt) || '时间未知'}，凭据 ${String(evidence.kind ?? '?')}），但写不回去：`
        + `${restored?.reason || '没有原因'}`,
    }
  }

  const wroteCookie = Number(restored.wrote?.cookie?.written ?? 0)
  const wroteStorage = Number(restored.wrote?.storage?.written ?? 0)
  const skippedCookie = Number(restored.wrote?.cookie?.skipped ?? 0)
  const did = `写回 cookie ${wroteCookie} 条（已存在的跳过 ${skippedCookie} 条）、storage ${wroteStorage} 项`
  // 0.12.3：落地的地址是**站点根**（不再是原来那个 `/sign_in`），结论里写清落在哪
  const landedUrl = asText(restored.navigatedTo) || asText(restored.url) || url
  const nav = restored.refreshed === true
    ? `写回后导航到 ${landedUrl} 完成（等到了 did-finish-load）`
    : `写回后导航没成功（${restored.reason || '未知原因'}）`
  const verdict = await recheck()

  const restoreNote = `快照（${asText(found.snapshot.savedAt) || '时间未知'}，凭据 ${String(evidence.kind ?? '?')}）${did}，${nav}`
  const timeline = `采样：${(verdict.samples ?? []).join(' / ') || '没有采样'}`
  if (verdict.loggedIn === true) {
    restoredThisRun.set(site, { at: new Date(began).toISOString(), action: 'restored' })
    // 0.12.3：稳住了才算成功，成功之后**立刻**把页面上的这份存回去（站点可能已经换发了新 token）
    const resaved = await resaveNow(landedUrl)
    return {
      ...base,
      url: landedUrl,
      navigatedTo: landedUrl,
      action: 'restored',
      reason: `${restoreNote}；刷新后页面自证已登录并稳了 ${Math.round(Number(verdict.stableMs ?? 0) / 1000)} 秒`
        + `（${String(verdict.kind ?? '')}；${timeline}）；${resaved.note}`,
      resaved: resaved.detail,
    }
  }
  if (verdict.loggedIn === false) {
    restoredThisRun.set(site, { at: new Date(began).toISOString(), action: 'restore-ineffective' })
    return {
      ...base,
      action: 'restore-ineffective',
      reason: `${restoreNote}；刷新后仍是未登录（最后一拍：${String(verdict.reason || verdict.kind || '没有证据')}；${timeline}）`
        + '——本进程不再重试，等真正登录之后覆盖快照',
    }
  }
  restoredThisRun.set(site, { at: new Date(began).toISOString(), action: 'restore-unverified' })
  return {
    ...base,
    action: 'restore-unverified',
    reason: `${restoreNote}；刷新后读不到页面事实（${String(verdict.reason || '未知')}；${timeline}）：写回做了，效果没验到`,
  }
}
