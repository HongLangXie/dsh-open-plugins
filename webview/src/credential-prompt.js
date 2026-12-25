/**
 * 「登录成功后是否保存这个站的账号密码」（0.14.1）——宿主那一半。
 *
 * 需求全文：登录成功后询问是否保存；保存后点击输入框会弹出候选项，点选对应项就会全部填入。
 *
 * 前半句是本文件；后半句已经由 0.14.0 的密码本面板（`autofill.js` + `autofill-script.js`）实现：
 * 存下来之后，下一次在登录页点输入框就会弹出「已保存的账户」，点一下账号密码一起填好。
 *
 * 一条链路，四步（每一步都**只用**已有实现，不在这里重写页面语义）：
 *   1. **记值**：登录页上每轮读一次两个输入框的当前值 → 只进**宿主内存**
 *      （`Map<站点, {username, password, at}>`，20 分钟过期）。不写日志、不写文件、不写 `library.json`。
 *   2. **判成功**：用现有登录口径——**页面没有可见 `input[type=password]`**（`readTypedCredentials`
 *      返回 `no-password-field`）**且** URL 不命中登录页正则（`session-autosave.js` 的 `isLoginUrl`）。
 *      上一轮是登录页、这一轮不是，就是"登录成功了"。
 *   3. **问**：注入 `autofill-script.js` 的 `promptSave()` 卡片（Shadow DOM，
 *      标题 `保存「<站点>」的账号密码？` + 一行账号 + `••••••` + `保存` / `不用`）。
 *      页面只回 `window.__dshAutofill.saveAnswer = {choice, at}`——**页面永远碰不到凭据服务**。
 *   4. **收**：下一轮 tick 用 `takeSaveAnswer()` 取走答案、**取完即删**：
 *      `save` → `writeSitePassword()`（写 `webview/<name>`）+ 更新站点段 `username`；
 *      `skip` → 记进"用户拒绝过"的内存集合，本进程不再问。
 *
 * 四条硬约束：
 *   - **密码只在内存里活一趟**：进 `typed` 之前之后都不落盘、不进日志 / 结论 / details；
 *     任何要外露的字符串都过 `scrub()`（失败给的是客户端原文，宁可多抹一遍）。
 *     `credentialPromptStatus()` 里只有**长度**，没有值。
 *   - **每站每进程最多问 1 次**（`asked`）；用户点过 `不用` 就进 `declined`，本进程永不再问。
 *   - **有界**：卡片挂着超过 `PENDING_TTL_MS` 没人点就作废（不重问）；答案读取失败只记一笔、不重试；
 *     上一轮还没回收完就不再叠一张新卡片。
 *   - **不抢页面**：队列里已经有命令（人 / 别的工具正等着）时这一轮直接让路，绝不插一条 `eval`。
 *
 * 触发点**只有一处**：`login-watchdog.js` 的 `runTick()`（每 5～15 秒一拍，正好是"登录那一下"的粒度）。
 * 那里只加一行调用，不碰它的主流程。
 */
import {
  buildPromptCode,
  buildReadTypedCode,
  buildTakeAnswerCode,
  SAVE_PROMPT_VERSION,
} from './autofill-script.js'
import { resolveDshHome } from './home.js'
import { isLoginUrl } from './session-autosave.js'
import { jsonSafe, runPageCommand } from './runner.js'
import {
  normalizeSites,
  readSiteForLogin,
  readSitesStore,
  sitePasswordConfigured,
  writeSitePassword,
} from './sites-store.js'
import { readStore, serialized, writeStore } from './store.js'

/** 记住的输入值活多久（需求是登录成功时询问一次，不值得留更久）。 */
export const TYPED_TTL_MS = 20 * 60_000
/** 卡片挂着多久没人点就作废（不重问，也不一直占着内存）。 */
export const PENDING_TTL_MS = 5 * 60_000
/** 读值 / 注入 / 回收的等待上限（都是一次 `eval`，不碰网络）。 */
const EVAL_WAIT_MS = 10_000

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** URL → host（不是 http/https 返回空串）。 */
function hostOf(value) {
  try {
    const parsed = new URL(String(value ?? ''))
    if (!['http:', 'https:'].includes(parsed.protocol)) return ''
    return parsed.host.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * 把密码从任何要外露的字符串里抹掉。
 *
 * 为什么需要：`runPageCommand` 失败时 `summary` 里带的是客户端 / 页面的**原文**，
 * 而这条链路上页面确实知道密码。宁可多抹一遍，也不许它进结论或日志（与 `autofill.js` 同一做法）。
 */
function scrub(text, secrets) {
  let value = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 3) continue
    value = value.split(secret).join('***')
  }
  return value
}

/**
 * 把**命令通道自己留的那份回包**里的密码抹掉（0.14.1 真机验证时发现的真实泄露路径）。
 *
 * 为什么必须有这一步：`runner.js` 的 `runPageCommand` 会把客户端的回报原样交给探针记账，
 * 而 `probe.js` 的 `snapshot()` 会把最近 3 条回包（`history`）当作排障信息交出去——
 * `tools.js` 在工具失败时会把 `snap.history` 放进 details，`runner.js` 解释"客户端没吭声"
 * 时也会读它。于是**读输入框那一次 eval 的返回值（含密码）就留在了这个环形缓冲里**。
 * 实测：`JSON.stringify(hub.snapshot())` 里能搜到明文密码。
 *
 * 做法：这次 `eval` 一返回就立刻按**引用**把那条回包的值抹成 `null`（`snapshot()` 给的是
 * `history.slice(0, 3)`，元素是同一批对象，所以按引用改就改到了内部那份——已实测）。
 * 只处理 `snapshot()` 看得见的那 3 条：更老的条目永远进不了前三，也就不可能再被交出去。
 *
 * @returns {number} 抹了几条
 */
function wipeHubEcho(hub, secret) {
  if (typeof secret !== 'string' || secret.length < 3) return 0
  let wiped = 0
  try {
    const snap = typeof hub.snapshot === 'function' ? hub.snapshot() : null
    const history = Array.isArray(snap?.history) ? snap.history : []
    for (const entry of history) {
      if (!entry || typeof entry !== 'object') continue
      let holds = false
      try { holds = JSON.stringify(entry.value ?? null).includes(secret) } catch { holds = false }
      if (!holds && String(entry.error ?? '').includes(secret)) holds = true
      if (!holds) continue
      entry.value = null
      entry.error = null
      wiped += 1
    }
  } catch {
    // 抹不掉也不能把这条链路弄崩：下面还有 `scrub()` 兜住所有外露的字符串
  }
  return wiped
}

// ---------------------------------------------------------------- 进程内记账

/** 进程内那一份运行时（`installCredentialPrompt` 装、`resetCredentialPrompt` 清）。 */
let active = null

/**
 * 装好"登录成功后问一句"这一段：登记 `ctx` / `hub`，并把清理挂到 `ctx.effect` 上（**可逆**）。
 *
 * 清理必须做：`typed` 里有密码、`asked` / `declined` 是"问过没有"的判据。
 * 插件关掉再开（`set_bundle` off → on）必须从零开始——否则那个站看起来"再也不问了"。
 *
 * @param {object} ctx 插件上下文
 * @param {object} hub 命令通道
 * @returns {{installed:boolean, version:number, already:boolean}}
 */
export function installCredentialPrompt(ctx, hub) {
  const already = active !== null
  active = {
    ctx,
    hub,
    dshHome: resolveDshHome(),
    startedAt: Date.now(),
    /** 站点名 → {username, password, at}（**只在内存里**，20 分钟过期） */
    typed: new Map(),
    /** 站点名集合：本进程已经问过（哪怕卡片还在挂着） */
    asked: new Set(),
    /** 站点名集合：用户点过「不用」，本进程不再问 */
    declined: new Set(),
    /** 站点名 → {at, pageHost}：卡片正挂在页面上、等答案 */
    pending: new Map(),
    /** 上一次观察到的页面：{url, host, isLogin, site, at} */
    last: null,
    /** 累计计数（只报数字，`credentialPromptStatus()` 读它） */
    stats: { ticks: 0, recorded: 0, prompted: 0, saved: 0, skipped: 0, failed: 0, expired: 0 },
    /** 最近一次动作（**不含密码**） */
    lastAction: null,
  }
  ctx.effect(function () {
    return function () { resetCredentialPrompt('插件卸载 / 禁用') }
  }, 'webview: 登录后询问保存账号密码')
  return { installed: true, version: SAVE_PROMPT_VERSION, already }
}

/** 清掉进程内记账（幂等；`ctx.effect` 的清理函数调它）。密码随 `typed` 一起丢掉。 */
export function resetCredentialPrompt(reason) {
  const had = active
  active = null
  return {
    reset: had !== null,
    prompted: had?.stats.prompted ?? 0,
    saved: had?.stats.saved ?? 0,
    skipped: had?.stats.skipped ?? 0,
    reason: String(reason ?? ''),
  }
}

/**
 * 排障用（只读、**不含任何密码**）：这段还活着没有、问过几次、记了几个站的输入值。
 *
 * 密码只以**长度**出现（`passwordLength`），连截图都截不到值。
 */
export function credentialPromptStatus() {
  if (active === null) return { installed: false }
  const now = Date.now()
  return {
    installed: true,
    version: SAVE_PROMPT_VERSION,
    elapsedMs: now - active.startedAt,
    typedTtlMs: TYPED_TTL_MS,
    pendingTtlMs: PENDING_TTL_MS,
    stats: { ...active.stats },
    typed: [...active.typed.entries()].map(function ([name, entry]) {
      return {
        name,
        username: entry.username,
        passwordLength: entry.password.length,
        ageMs: now - entry.at,
        fresh: now - entry.at <= TYPED_TTL_MS,
      }
    }),
    asked: [...active.asked],
    declined: [...active.declined],
    pending: [...active.pending.entries()].map(function ([name, entry]) {
      return { name, ageMs: now - entry.at, pageHost: entry.pageHost }
    }),
    last: active.last === null ? null : { ...active.last },
    lastAction: active.lastAction === null ? null : { ...active.lastAction },
  }
}

// ---------------------------------------------------------------- 站点段：补 username

/**
 * 把站点段里某条的 `username` 换掉（`page_site_edit` 没有"改账号"这个 action，而这里**必须**改：
 * 使用者登录用的账号可能和账本里记的不一样，存了密码却配着旧账号就是"下次点一下就登错号"）。
 *
 * 走的仍是 `store.js` 那唯一一道 IO 门（`serialized` + `readStore` / `writeStore` + `normalizeSites`），
 * 与 `sites-store.js` 的 `persistSites` 同一套规则（整份写回、其余段原样带上、`sitesVersion` 自增）。
 *
 * @returns {Promise<{ok:boolean, name?:string, username?:string, sitesVersion?:number, reason?:string}>}
 */
async function updateSiteUsername(siteName, username, dshHome) {
  try {
    return await serialized(async function () {
      const store = await readStore(dshHome)
      const data = store.data
      const sites = normalizeSites(data.sites)
      const wanted = asText(siteName).toLowerCase()
      const at = sites.findIndex(function (site) { return site.name.toLowerCase() === wanted })
      if (at < 0) return { ok: false, reason: `站点里没有「${siteName}」（账号没更新）` }
      const next = sites.slice()
      next[at] = { ...next[at], username: asText(username) }
      const sitesVersion = (Number(data.sitesVersion) > 0 ? Math.round(Number(data.sitesVersion)) : 0) + 1
      await writeStore(store.file, {
        sites: normalizeSites(next.map(function (site, index) {
          return {
            name: site.name, url: site.url, username: site.username,
            note: site.note, autofill: site.autofill, order: index,
          }
        })),
        sitesVersion,
        history: data.history,
        favorites: data.favorites,
      })
      return { ok: true, name: next[at].name, username: next[at].username, sitesVersion }
    })
  } catch (error) {
    return { ok: false, reason: `写不进站点段（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }
}

// ---------------------------------------------------------------- 编排

/** 一次观察的结论（`reason` 永远是人能看懂的中文，**永远不含密码**）。 */
function baseResult() {
  return {
    ticked: false,
    isLogin: false,
    recorded: false,
    prompted: false,
    claimed: false,
    saved: false,
    declined: false,
    site: '',
    url: '',
    reason: '',
  }
}

/**
 * 一轮：记值 → 判登录成功 → 问一句 → 收答案。**看门狗每拍调一次**，别在别处调。
 *
 * 幂等且可重入：它自己只看当前页，不记"第几轮"。队列里有命令就让路（`reason: 'yield-queue'`）。
 *
 * @param {{ctx?:object, hub?:object, url?:string, dshHome?:string, via?:string}} input
 * @returns {Promise<object>} 见 `baseResult()`；`ticked:false` 表示这一轮根本没插手
 */
export async function maybePromptCredentialSave(input) {
  const runtime = active
  const ctx = input?.ctx ?? runtime?.ctx
  const hub = input?.hub ?? runtime?.hub
  const dshHome = input?.dshHome ?? runtime?.dshHome ?? resolveDshHome()
  const via = asText(input?.via) || 'watchdog'
  const out = baseResult()

  /** 这条链路上出现过的密码：只用来抹除，绝不外露。 */
  const secrets = []
  const note = function (action, detail) {
    if (runtime === null) return
    runtime.lastAction = {
      at: new Date().toISOString(),
      via,
      action,
      site: out.site,
      reason: scrub(detail, secrets).slice(0, 200),
    }
  }

  if (!hub || typeof hub.enqueue !== 'function') {
    out.reason = '没有命令通道（客户端半边没挂上）'
    return out
  }
  if (runtime !== null) runtime.stats.ticks += 1

  // 0. 让路：队列里已经有命令（人 / 别的工具正等着）时，别往里插一条 `eval`
  const snap = hub.snapshot()
  if (snap.client.polls === 0) {
    out.reason = '客户端半边还没来轮询（浏览器没打开 / 页面没加载完）'
    return out
  }
  if (snap.queued > 0) {
    out.reason = `队列里还有 ${snap.queued} 条命令，这一轮让路`
    return out
  }

  // 1. 读当前页：**一个 eval 同时回答两件事**——有没有可见密码框（是不是登录页）与两个输入框现在的值。
  //    密码在这一步进内存（`typed`），随后立刻从返回值里丢掉、只留长度。
  const read = await runPageCommand(hub, 'eval', { code: buildReadTypedCode({}) }, EVAL_WAIT_MS)
  out.ticked = true
  if (read.failed === true) {
    out.reason = `读不到当前页：${scrub(read.summary, secrets)}`
    note('read-failed', out.reason)
    return out
  }
  // **先把这次的密码收进局部量，再抹掉命令通道里那份回包**（顺序反了就把值抹没了）。
  // 为什么必须抹：`probe.js` 的 `snapshot()` 会把最近 3 条回包当排障信息交给 `tools.js` /
  // `runner.js` 的 details，而这条 `eval` 的返回值里就有密码（见 `wipeHubEcho`）。
  const page = read.value?.value ?? {}
  const typedPassword = typeof page.pass === 'string' ? page.pass : ''
  if (typedPassword.length > 0) {
    const wiped = wipeHubEcho(hub, typedPassword)
    if (wiped > 0 && runtime !== null) runtime.stats.echoWiped = (runtime.stats.echoWiped ?? 0) + wiped
    // `read.value` 与 `page` 是同一个对象：抹掉它，宿主这边任何地方 stringify 都拿不到密码
    try { read.value.value.pass = '' } catch { /* 忽略 */ }
  }
  const pageUrl = asText(page.url) || asText(input?.url)
  out.url = pageUrl
  const host = hostOf(pageUrl)
  const hasPasswordField = page.ok === true
  // 登录页的**统一口径**：有可见密码框，或 URL 命中登录页形状（两者都否才算"登录成功了"）
  const loginPage = hasPasswordField || isLoginUrl(pageUrl)
  out.isLogin = loginPage

  if (loginPage && hasPasswordField) {
    // 2. 登录页：记下"人刚输入了什么"（只进内存，20 分钟过期）
    const site = await resolveSiteByName(host, pageUrl, dshHome)
    const username = asText(page.user)
    const password = typedPassword
    if (site !== null) {
      out.site = site.name
      if (runtime !== null) {
        if (username.length > 0 || password.length > 0) {
          secrets.push(password)
          runtime.typed.set(site.name, { username, password, at: Date.now() })
          runtime.stats.recorded += 1
          out.recorded = true
          out.reason = `记下「${site.name}」这一页刚输入的账号密码（只在宿主内存里，20 分钟内有效）`
        } else {
          out.reason = `「${site.name}」的登录页还是空的（两个框都没值），这一轮不记`
        }
      }
    } else {
      out.reason = `这个 host（${host || '未知'}）对不上站点段里的任何一条，不记输入值`
    }
    if (runtime !== null) runtime.last = { url: pageUrl, host, isLogin: true, site: out.site, at: Date.now() }
    note('recorded', out.reason)
    return out
  }

  // 3. 不是登录页：先把挂在页面上的答案收回来（**任何**非登录页上都收，哪怕地址换了）
  if (runtime !== null && runtime.pending.size > 0) {
    await reclaim(runtime, ctx, hub, dshHome, host, out, secrets, note)
    if (out.saved === true || out.declined === true) out.claimed = true
  }

  // 4. 判"刚刚登录成功"：上一轮是登录页、这一轮不是
  const prev = runtime === null ? null : runtime.last
  if (runtime !== null) runtime.last = { url: pageUrl, host, isLogin: false, site: '', at: Date.now() }
  if (prev === null || prev.isLogin !== true) {
    if (out.reason === '') out.reason = '这一页已经不是登录页，但上一轮也不是：没有"刚刚登录成功"这回事'
    note('no-transition', out.reason)
    return out
  }

  const siteName = asText(prev.site)
  if (siteName === '') {
    out.reason = '上一轮虽然是登录页，但那页对不上站点段里的任何一条，不知道该存给谁'
    note('no-site', out.reason)
    return out
  }
  out.site = siteName
  const found = await readSiteForLogin(siteName, dshHome)
  if (!found.site) {
    out.reason = `上一轮登录页认的是「${siteName}」，但它已经不在站点段里了（不存）`
    note('site-gone', out.reason)
    return out
  }

  // 4.1 该站刚输入的值还在内存里吗（过期就算了，不去猜）
  const entry = runtime.typed.get(siteName)
  if (!entry) {
    out.reason = `「${siteName}」登录成功了，但内存里没有它刚输入的账号密码（多半是重启过 / 超过 ${Math.round(TYPED_TTL_MS / 60_000)} 分钟），不问`
    note('no-typed', out.reason)
    return out
  }
  if (Date.now() - entry.at > TYPED_TTL_MS) {
    runtime.typed.delete(siteName)
    runtime.stats.expired += 1
    out.reason = `「${siteName}」记的输入值放了超过 ${Math.round(TYPED_TTL_MS / 60_000)} 分钟，作废（API 只在内存里，不会留着）`
    note('typed-expired', out.reason)
    return out
  }
  secrets.push(entry.password)

  // 4.2 有界：每站每进程最多问一次；使用者选择「不用」后永不再问；卡片还挂着也不叠第二张
  if (runtime.declined.has(siteName)) {
    out.reason = `之前已经问过「${siteName}」并且点了「不用」，本进程不再问`
    note('declined', out.reason)
    return out
  }
  if (runtime.asked.has(siteName)) {
    out.reason = `本进程已经问过「${siteName}」一次了（每站只问一次）`
    note('asked', out.reason)
    return out
  }
  if (runtime.pending.has(siteName)) {
    out.reason = `「${siteName}」的保存提示还挂在页面上没点，不重复问`
    note('pending', out.reason)
    return out
  }

  // 4.3 只在"没有密码"或"账号变了"时才问（已经存着同一个账号的密码，再问就是骚扰）
  const configured = await sitePasswordConfigured(ctx, siteName)
  if (configured.unavailable === true) {
    out.reason = `宿主没有 credentials 服务，存不了密码（所以不问）`
    note('no-credentials', out.reason)
    return out
  }
  const storedUser = asText(found.site.username)
  const sameUser = storedUser !== '' && storedUser.toLowerCase() === asText(entry.username).toLowerCase()
  if (configured.configured === true && sameUser) {
    out.reason = `「${siteName}」已经存着 ${storedUser} 的密码了，不重复问`
    note('already-saved', out.reason)
    return out
  }

  // 5. 注入卡片（只把**账号**发给页面；密码一个字节都不进这张卡）
  const code = buildPromptCode({ site: siteName, user: asText(entry.username) })
  const prompted = await runPageCommand(hub, 'eval', { code }, EVAL_WAIT_MS)
  // **注入成功之后才记"问过"**：页面还在装载（`document-loading`）时脚本会主动拒绝，
  // 那种拒绝必须留到下一轮再试——先记账就等于"这一次没弹成，这一站本进程再也问不到"。
  if (prompted.failed === true) {
    runtime.stats.failed += 1
    out.reason = `保存提示没注入进去：${scrub(prompted.summary, secrets)}`
    note('prompt-failed', out.reason)
    return out
  }
  const verdict = prompted.value?.value ?? {}
  if (verdict.ok !== true) {
    runtime.stats.failed += 1
    out.reason = `保存提示没注入进去：${asText(verdict.reason) || '页面脚本没给原因'}`
    note('prompt-refused', out.reason)
    return out
  }
  runtime.asked.add(siteName)
  runtime.pending.set(siteName, { at: Date.now(), pageHost: host })
  runtime.stats.prompted += 1
  out.prompted = true
  out.reason = verdict.already === true
    ? `「${siteName}」这一页之前已经弹过保存提示，不重复弹`
    : `已在页面顶部问一句「是否保存「${siteName}」的账号密码」（点保存才会写进凭据服务）`
  note('prompted', out.reason)
  return out
}

/** 按 host 找站点（同 host 多条时用 `readSitesStore` 的第一条：它就是 order 最小的那条）。 */
async function resolveSiteByName(host, pageUrl, dshHome) {
  if (!host) return null
  const store = await readSitesStore(dshHome)
  const same = store.sites.filter(function (site) { return hostOf(site.url) === host })
  if (same.length === 0) return null
  if (same.length === 1) return same[0]
  // 同 host 多条：只认 URL 路径前缀对得上的那一条（对不上就不猜——接错账户比不问危险）
  const pagePath = (() => { try { return new URL(pageUrl).pathname } catch { return '' } })()
  const scored = same.map(function (site) {
    const path = (() => { try { return new URL(site.url).pathname } catch { return '' } })()
    return { site, score: path && pagePath.indexOf(path) === 0 ? path.length : -1 }
  }).sort(function (left, right) { return right.score - left.score })
  if (scored[0].score < 0) return null
  if (scored.length > 1 && scored[1].score === scored[0].score) return null
  return scored[0].site
}

/**
 * 回收页面上的答案（**取一次就够，取不到不重试**），并落到该落的地方。
 *
 * - `save` → `writeSitePassword()`（凭据服务 `webview/<name>`）+ 更新站点段 `username`；
 * - `skip` → 记进 `declined`，本进程不再问；
 * - `answer === null` 且卡片还在 → 用户还没点，保持 `pending`（超过 `PENDING_TTL_MS` 才作废）。
 */
async function reclaim(runtime, ctx, hub, dshHome, pageHost, out, secrets, note) {
  const now = Date.now()
  // 先作废超时的（卡片多半已经随导航消失，答案不会来了）
  for (const [name, entry] of [...runtime.pending.entries()]) {
    if (now - entry.at <= PENDING_TTL_MS) continue
    runtime.pending.delete(name)
    runtime.typed.delete(name)
    runtime.stats.expired += 1
    note('pending-expired', `「${name}」的保存提示挂了超过 ${Math.round(PENDING_TTL_MS / 60_000)} 分钟没人点，作废`)
  }
  if (runtime.pending.size === 0) return

  const outcome = await runPageCommand(hub, 'eval', { code: buildTakeAnswerCode() }, EVAL_WAIT_MS)
  if (outcome.failed === true) {
    // 读不到答案就放弃这一张（**不重试**）：页面已经换了，重试只会一直空转
    for (const name of [...runtime.pending.keys()]) runtime.pending.delete(name)
    runtime.stats.failed += 1
    out.reason = `取不到页面上的答案：${scrub(outcome.summary, secrets)}`
    note('take-failed', out.reason)
    return
  }
  const value = outcome.value?.value ?? {}
  const answer = value.answer && typeof value.answer === 'object' ? value.answer : null
  if (answer === null) {
    out.reason = '保存提示还挂在页面上，用户还没点（下一轮再看）'
    note('await-answer', out.reason)
    return
  }

  const choice = asText(answer.choice)
  // 答案只对"当时弹卡片的那一页"有效；换站 / 换 host 了就不认（宁可当作没答，也不存错站）
  const target = [...runtime.pending.entries()].find(function ([name, entry]) {
    return entry.pageHost === pageHost
  })
  const siteName = target === undefined ? '' : target[0]
  for (const name of [...runtime.pending.keys()]) runtime.pending.delete(name)
  if (siteName === '') {
    out.reason = '页面上有保存答案，但它对不上当前这一页（换了站的答案不认，不存）'
    note('answer-missed', out.reason)
    return
  }
  out.site = siteName

  if (choice !== 'save') {
    runtime.declined.add(siteName)
    runtime.typed.delete(siteName)
    runtime.stats.skipped += 1
    out.declined = true
    out.reason = `「${siteName}」的账号密码按你的选择没有保存（本进程不再问）`
    note('skipped', out.reason)
    return
  }

  // save：密码只在内存里活到这一行，写完立刻丢掉
  const entry = runtime.typed.get(siteName)
  if (!entry || entry.password.length === 0) {
    runtime.typed.delete(siteName)
    runtime.stats.failed += 1
    out.reason = `点了保存，但「${siteName}」刚输入的密码已经不在内存里了（不重试、也不猜）`
    note('save-no-secret', out.reason)
    return
  }
  secrets.push(entry.password)
  const written = await writeSitePassword(ctx, siteName, entry.password)
  runtime.typed.delete(siteName)
  if (written.ok !== true) {
    runtime.stats.failed += 1
    out.reason = `点了保存，但密码没存上：${scrub(written.reason, secrets) || '未知原因'}`
    note('save-failed', out.reason)
    return
  }
  // 账号跟着换掉（登录用的账号可能和账本里记的不一样）
  const updated = await updateSiteUsername(siteName, entry.username, dshHome)
  runtime.stats.saved += 1
  out.saved = true
  out.reason = `已保存「${siteName}」的账号密码（凭据服务 ${written.scope || 'webview'}/<name>，`
    + `账号 ${entry.username || '(空)'}，密码长度 ${entry.password.length}）；`
    + (updated.ok === true
      ? `站点段的账号也更新了（sitesVersion ${updated.sitesVersion}）`
      : `站点段的账号没更新：${scrub(updated.reason, secrets)}`)
    + '；下次在登录页点输入框就会弹出「已保存的账户」，点一下账号密码一起填好'
  note('saved', out.reason)
}

/** 把一轮结论念成一句话（看门狗日志里要用；没有可说的就回空串）。 */
export function credentialPromptLine(result) {
  if (!result || result.ticked !== true) return ''
  if (result.prompted === true) return `保存提示：${result.reason}`
  if (result.saved === true) return `保存提示：${result.reason}`
  if (result.declined === true) return `保存提示：${result.reason}`
  return ''
}
