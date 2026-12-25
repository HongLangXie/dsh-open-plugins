/**
 * "打开一个已知站点时，先试着把会话接回来"（0.8.0）。
 *
 * 顺序是**固定的三步**，每一步都要能独立失败：
 *   1. 有快照 → 写回 cookie / localStorage，再导航刷新一次（`restoreSession`）；
 *   2. 刷新之后**用页面事实判断**登录态：`input[type=password]` 还看得见没有；
 *   3. 仍是登录页、而这个站存了密码 → 走已有的账号密码登录（`loginFlow`，与 `page_login` 同一份实现）。
 *
 * 三条硬约定：
 *   - **不假成功**：结论只认"可见密码框"这一个证据。恢复写回了多少条 cookie 不算登录成功，
 *     `loginFlow` 自己说成功也不算——最后再探一次页面；
 *   - **不重复提交**：登录入口共用 `login-gate.js`。客户端的自动登录意图（页面落到已知站点时
 *     它会自己发一条）可能已经在跑，这里就不并行再开一段，而是**等它跑完**再看结论；
 *   - **有界**：整段 150 秒上限，判登录态 / 等别人的登录各有自己的上限，超了就如实说"还没落地"。
 *
 * 这里**不碰** httpOnly：页面 JS 读不到的东西就是拿不到。快照恢复不了时结论里会直说
 * "该站会话靠 httpOnly cookie，存不了"，而不是让人以为"恢复功能坏了"。
 */
import { loginFlow } from './login.js'
import { PASSWORD_PROBE } from './login-form.js'
import { beginLogin, endLogin, loginInFlight } from './login-gate.js'
import { jsonSafe, runPageCommand } from './runner.js'
import { readSitesStore, sitePasswordConfigured } from './sites-store.js'
import { captureSession, restoreSession } from './session-snapshot.js'
import { readSession, saveSession } from './session-store.js'

/** 整段（恢复 + 判态 + 补登录）的上限。 */
const RESUME_BUDGET_MS = 150_000
/** 刷新之后给页面多少时间把"登录页 / 门户页"渲染出来再判。 */
const JUDGE_MS = 12_000
/** 别人的登录意图在跑时，最多等它多久。 */
const BUSY_WAIT_MS = 40_000
/** 轮询间隔。 */
const POLL_MS = 700

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** URL → 参与站点匹配的几段；不是 http/https 就返回 null（about:blank 之类不参与）。 */
function parseUrl(value) {
  try {
    const parsed = new URL(String(value ?? ''))
    if (!['http:', 'https:'].includes(parsed.protocol)) return null
    return { host: parsed.host.toLowerCase(), hostname: parsed.hostname.toLowerCase(), path: parsed.pathname || '/', href: parsed.href }
  } catch {
    return null
  }
}

/**
 * 当前地址落到哪条站点上。
 *
 * 同 host 有多条站点（工作号 / 个人号）时**不猜**：只认 URL 路径前缀最长的那个，
 * 并列就放弃恢复——接错账户的会话比"没接回来"危险得多（与客户端 `pickSite` 同一立场）。
 *
 * 0.12.0 起导出：会话自动保存（`session-autosave.js`）用的是**同一份**匹配逻辑——
 * "恢复时认哪个站"和"自动存时记到哪个站名下"必须是同一个答案，两处各写一套迟早会分叉。
 *
 * @param {Array<object>} sites 站点段（已规整）
 * @param {string} pageUrl 当前页地址
 * @returns {{site: null|object, reason: string}}
 */
export function pickSiteForUrl(sites, pageUrl) {
  const page = parseUrl(pageUrl)
  if (!page) return { site: null, reason: '当前地址不是 http/https，不参与站点匹配' }
  const list = sites.filter(function (site) {
    const probe = parseUrl(site.url)
    return probe !== null && probe.host === page.host
  })
  if (list.length === 0) return { site: null, reason: `站点里没有 host 为 ${page.host} 的站` }
  if (list.length === 1) return { site: list[0], reason: '' }
  const scored = list.map(function (site) {
    const probe = parseUrl(site.url)
    const prefix = probe !== null && page.path.indexOf(probe.path) === 0 ? probe.path.length : -1
    return { site, score: prefix }
  })
  scored.sort(function (left, right) { return right.score - left.score })
  if (scored[0].score >= 0 && (scored.length === 1 || scored[1].score < scored[0].score)) {
    return { site: scored[0].site, reason: '' }
  }
  const names = list.map(function (site) { return site.name }).join(' / ')
  return { site: null, reason: `这个 host 有 ${list.length} 个站点（${names}），不知道该接哪一条会话：请直接打开具体站点的地址` }
}

/** 探一次"页面上还有没有可见密码框"。读不到回 `visible: null`（不是 0，别把未知当已登录）。 */
async function probePassword(hub, waitMs) {
  const outcome = await runPageCommand(hub, 'eval', { code: PASSWORD_PROBE }, Math.max(1, waitMs))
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
 * 有界地等"登录页消失"：见到 0 个可见密码框就算成了，等不到就返回最后一次的事实。
 *
 * @returns {Promise<{loggedIn: boolean|null, visible: number|null, url: string, waitedMs: number, polls: number, reason: string}>}
 */
async function waitForLoggedIn(hub, budgetMs, left) {
  const began = Date.now()
  let last = { visible: null, url: '', reason: '' }
  let polls = 0
  while (Date.now() - began < budgetMs && left() > 0) {
    const probe = await probePassword(hub, Math.min(5_000, left()))
    polls += 1
    if (probe.visible !== null) last = probe
    if (probe.visible === 0) {
      return { loggedIn: true, visible: 0, url: probe.url, waitedMs: Date.now() - began, polls, reason: '' }
    }
    await sleep(POLL_MS)
  }
  return {
    loggedIn: last.visible === null ? null : false,
    visible: last.visible,
    url: last.url,
    waitedMs: Date.now() - began,
    polls,
    reason: last.reason,
  }
}

/** 抓一份会话存到站点名下（登录成功之后调用；失败**不影响**登录结论）。 */
export async function captureAfterLogin(hub, siteName, dshHome) {
  try {
    const captured = await captureSession({ hub })
    if (captured.ok !== true) return { ok: false, site: siteName, reason: captured.reason || '抓取失败' }
    if (captured.cookieCount === 0 && captured.storageCount === 0) {
      return { ok: false, site: siteName, reason: '页面上没有可读的 cookie 与 localStorage（全是 httpOnly 或本来就是空）' }
    }
    const saved = await saveSession(siteName, captured, dshHome)
    return { ...saved, host: captured.host, dropped: captured.dropped ?? saved.dropped }
  } catch (error) {
    return { ok: false, site: siteName, reason: `保存会话时出错（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }
}

/**
 * 打开一个地址之后：有快照就恢复，恢复不了就补一次登录，最后如实说结果。
 *
 * @param {{ctx: object, hub: object, url: string, dshHome?: string}} input
 * @returns {Promise<object>} `{attempted, site?, summary?, text?, details?}`；
 *   `attempted:false` 表示"这次没插手"（不是错误，调用方别把它当结论重复报）
 */
export async function resumeSessionForVisit(input) {
  const hub = input?.hub
  const ctx = input?.ctx
  const pageUrl = asText(input?.url)
  const dshHome = input?.dshHome
  const began = Date.now()
  const left = function () { return RESUME_BUDGET_MS - (Date.now() - began) }

  if (!hub || !pageUrl) return { attempted: false, reason: '没有地址或没有命令通道' }
  const store = await readSitesStore(dshHome)
  const picked = pickSiteForUrl(store.sites, pageUrl)
  if (!picked.site) return { attempted: false, reason: picked.reason }
  const site = picked.site
  const found = await readSession(site.name, dshHome)
  if (!found.snapshot) return { attempted: false, site: site.name, hasSnapshot: false, reason: '这个站还没有会话快照' }

  const notes = []
  const details = {
    site: site.name,
    host: found.snapshot.host,
    snapshotSavedAt: found.snapshot.savedAt,
    // 写回**之前**页面上有没有登录框：有 → 快照真的是这次登录的唯一来源；
    // 没有 → 站点自己的会话还在，这次"恢复了"不能算到快照头上（结论里必须说清）
    passwordVisibleBeforeRestore: null,
    restored: null,
    autoLogin: 'none',
    login: null,
    passwordVisible: null,
    loggedIn: null,
  }

  const before = await probePassword(hub, Math.min(5_000, Math.max(1, left())))
  details.passwordVisibleBeforeRestore = before.visible

  // 1. 写回 + 刷新
  const restored = await restoreSession({ hub }, found.snapshot)
  details.restored = restored.ok === true
    ? {
        cookieWritten: Number(restored.wrote?.cookie?.written ?? 0),
        cookieSkipped: Number(restored.wrote?.cookie?.skipped ?? 0),
        cookieDropped: Number(restored.wrote?.cookie?.dropped ?? 0),
        storageWritten: Number(restored.wrote?.storage?.written ?? 0),
        storageSkipped: Number(restored.wrote?.storage?.skipped ?? 0),
        storageDropped: Number(restored.wrote?.storage?.dropped ?? 0),
        refreshed: restored.refreshed === true,
      }
    : { ok: false, reason: restored.reason }
  if (restored.ok !== true) {
    return {
      attempted: true,
      site: site.name,
      summary: `会话没恢复：${restored.reason}`,
      text: '',
      details: jsonSafe(details),
    }
  }
  notes.push(`写回 cookie ${details.restored.cookieWritten} 条（已存在的跳过 ${details.restored.cookieSkipped} 条）`
    + `、storage ${details.restored.storageWritten} 项；刷新${details.restored.refreshed ? '完成' : `没成功（${restored.reason || '未知原因'}）`}`)

  // 2. 刷新之后先看登录态（判据只有一个：可见密码框还在不在）
  const judged = await waitForLoggedIn(hub, Math.min(JUDGE_MS, Math.max(1, left())), left)
  details.passwordVisible = judged.visible
  if (judged.loggedIn === true) {
    details.loggedIn = true
    // 写回之前就已经是登录态时**不许**把功劳算给快照：站点自己的会话（多半是 httpOnly cookie）还在
    const credited = details.passwordVisibleBeforeRestore !== 0
    return {
      attempted: true,
      site: site.name,
      summary: credited
        ? `会话已恢复：${site.name} 打开时是登录页，写回快照后就进了登录态（cookie / storage 都在页面里，没动密码）`
        : `会话已在：${site.name} 打开时就是登录态（站点自己的会话还在，多半是 httpOnly cookie）——`
          + '快照这次也写回了，但从这一回看不出是它起的作用',
      text: notes.join('\n'),
      details: jsonSafe(details),
    }
  }
  if (judged.loggedIn === null) {
    return {
      attempted: true,
      site: site.name,
      summary: `会话恢复后读不到登录态：${judged.reason || '页面里没读到密码框数量'}——不判断成功与否（可能在加载中，稍后再看）`,
      text: notes.join('\n'),
      details: jsonSafe(details),
    }
  }

  notes.push(`恢复后仍是登录页（页面上还有 ${judged.visible} 个可见密码框）：快照里的 cookie 不够用，多半是 httpOnly 的登录凭据，JS 读不到也存不了`)

  // 3. 仍是登录页：有密码就补一次账号密码登录
  //    0.14.0：站点档位说了算——`off` 完全不碰、`fill`（默认）只填不提交、`submit` 才点登录。
  //    快照照旧写回（那是会话的事）；这里挡的是"用账号密码自动提交"，
  //    看门狗 / 客户端意图 / 这里三处口径必须一致，否则档位只是半句话。
  const mode = asText(site.autofill) || 'fill'
  if (mode !== 'submit') {
    details.autoLogin = mode === 'off' ? 'skipped-autofill-off' : 'skipped-autofill-fill'
    return {
      attempted: true,
      site: site.name,
      summary: `会话没接回来：${site.name} 仍是登录页；该站设了 autofill:"${mode}"，`
        + (mode === 'off' ? '不自动填也不自动登录' : '自动填好账号密码但不点登录（要它自己登进去，把该站改成 submit）'),
      text: notes.join('\n'),
      details: jsonSafe(details),
    }
  }

  const configured = await sitePasswordConfigured(ctx, site.name)
  if (configured.configured !== true) {
    details.autoLogin = 'skipped-nopassword'
    return {
      attempted: true,
      site: site.name,
      summary: `会话没接回来：${site.name} 仍是登录页，而该站没有存密码（page_site_password 存一次才能自动登录）`,
      text: notes.join('\n'),
      details: jsonSafe(details),
    }
  }

  const inFlight = loginInFlight()
  if (inFlight !== null) {
    // 客户端落到已知站点时会自己发一条登录意图——别并行再开一段，等它跑完再看
    details.autoLogin = 'waited-intent'
    const settled = await waitForLoggedIn(hub, Math.min(BUSY_WAIT_MS, Math.max(1, left())), left)
    details.passwordVisible = settled.visible
    details.loggedIn = settled.loggedIn
    notes.push(`客户端的自动登录意图正在跑（站点「${inFlight.site}」，来源 ${inFlight.source}），等它结束后再看页面：`
      + (settled.loggedIn === true
        ? '登录框已消失'
        : `登了 ${Math.round(settled.waitedMs / 1000)} 秒登录框还在（可能还在跑，稍后用 page_state 复核）`))
    return {
      attempted: true,
      site: site.name,
      summary: settled.loggedIn === true
        ? `会话没免登录，但客户端已用账号密码登录完成：${site.name} 上没有登录框了`
        : `会话没接回来，客户端发起的自动登录 ${Math.round(settled.waitedMs / 1000)} 秒内还没落地（登录框还在）——没有假成功`,
      text: notes.join('\n'),
      details: jsonSafe(details),
    }
  }

  const taken = beginLogin(site.name, 'session-resume')
  if (taken.ok !== true) {
    details.autoLogin = 'skipped-busy'
    notes.push(`另一段登录正在跑（站点「${taken.holder.site}」，来源 ${taken.holder.source}），这次不重复提交`)
    return {
      attempted: true,
      site: site.name,
      summary: `会话没接回来；另一段登录正在进行（${taken.holder.source}），这次没有重复提交`,
      text: notes.join('\n'),
      details: jsonSafe(details),
    }
  }

  details.autoLogin = 'ran'
  let verdict
  try {
    verdict = await loginFlow({ site: site.name, submit: true }, ctx, hub, dshHome)
  } catch (error) {
    verdict = { ok: false, summary: `登录流程异常：${error?.message ?? error}`, reason: String(error?.message ?? error) }
  } finally {
    endLogin(taken.ticket)
  }
  details.login = {
    ok: verdict?.ok === true,
    step: verdict?.step ?? '',
    summary: String(verdict?.summary ?? ''),
    url: String(verdict?.url ?? ''),
    title: String(verdict?.title ?? ''),
  }

  // 4. 最终还是页面说了算：再探一次密码框（`loginFlow` 成功也只当旁证）
  const final = await waitForLoggedIn(hub, Math.min(8_000, Math.max(1, left())), left)
  details.passwordVisible = final.visible
  details.loggedIn = final.loggedIn

  if (final.loggedIn === true) {
    notes.push(`已改用账号密码登录，页面已没有登录框`)
    return {
      attempted: true,
      site: site.name,
      summary: `会话没接回来（该站靠 httpOnly cookie，存不了），已改用账号密码登录并成功：${final.url || details.login.url}`,
      text: notes.join('\n'),
      details: jsonSafe(details),
    }
  }
  if (final.loggedIn === null) {
    return {
      attempted: true,
      site: site.name,
      summary: `会话没接回来，账号密码登录也做了，但读不到页面上的登录态（${final.reason || '没读到密码框数量'}）——不判断成功与否`,
      text: notes.join('\n'),
      details: jsonSafe(details),
    }
  }
  return {
    attempted: true,
    site: site.name,
    summary: `会话没接回来，账号密码登录也没成功：页面上还有 ${final.visible} 个可见密码框（${details.login.summary || '登录流程没给原因'}）`,
    text: notes.join('\n'),
    details: jsonSafe(details),
  }
}
