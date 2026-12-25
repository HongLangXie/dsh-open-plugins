/**
 * 一键登录（`page_login`）的**编排**：从"打开登录页"到"确认进去了"，按页面事实一步一步走。
 *
 * 0.16.0 起从"单步表单"升级成**多步状态机**——因为使用者的站点不止一种登录方式：
 *   - 单步（账号 + 密码 + 按钮）：原有路径，泛微 OA / DeepSeek 都是这一种；
 *   - 两步（先账号、点"下一步"、再密码）：微软 / 部分 OA / 企业统一认证；
 *   - 图形验证码：**账号先填好并记住，验证码留给人**（要求：先把账号记住）；
 *   - 二次验证（身份验证器 6 位码）：本插件能自己算（`totp.js`，密钥存凭据服务），算不出来就停在这里等人；
 *   - 扫码：不代扫，说清"用 page_show 摆到眼前"。
 *
 * 每一轮都只做四件事：**探页面 → 按形态选一个动作 → 做完再探 → 直到"页面上没有登录框了"**。
 * 判据仍然只有一条：**可见的 `input[type=password]` 消失了**（地址变化只当旁证——泛微 OA 的登录页
 * 自己就在不停改地址，按地址判会误报成功）。
 *
 * 四条硬约定（与 0.5.0 一致，只是多了几种形态）：
 *   1. **有界**：整条链 75 秒，每一步都用剩余预算封顶；用完就停，说清停在哪一步。
 *   2. **不跳步**：任何一步失败立刻停，返回**原文原因**——绝不"填完就当登录成功"。
 *   3. **密码 / 验证器密钥不回声**：只进 `type` 的参数与页面输入框；结论、步骤、details 里一律抹掉。
 *   4. **客户端点「登录」与模型调 `page_login` 是同一段代码**（`loginFlow`），只是入口不同。
 */
import { resolveDshHome } from './home.js'
import { pushLibraryQuietly, rememberVisit } from './library.js'
import {
  hintSelectors,
  markLoginButton,
  filterVisibleSelectors,
  PASSWORD_SELECTORS,
  SUBMIT_SELECTORS,
  USERNAME_SELECTORS,
} from './login-form.js'
import { classifyLoginState, detectLoginError } from './login-probe.js'
import {
  asText,
  clickByText,
  judgeAfterSubmit,
  probeState,
  scrub,
  stepOk,
  tickRememberBoxes,
  typeInto,
  waitForState,
  waitRendered,
  runStep,
  pushNotice,
} from './login-steps.js'
import { jsonSafe, runPageCommand } from './runner.js'
import { normalizeUrl, readLoginSecret, readLoginSite } from './login-site.js'
import { readSiteForLogin } from './sites-store.js'
import { readSiteTotp, totpWithWindow } from './totp.js'

export { pushNotice }
export { readLoginSecret, readLoginSite }

/** 整条链的硬上限：超过就停，说清卡在哪一步。多步登录（账号 → 下一步 → 密码 → 验证码）要留够。 */
export const LOGIN_BUDGET_MS = 75_000
/** 打开登录页单独给 45 秒（与 `page_open` 一致：整页加载本来就要等）。 */
const OPEN_WAIT_MS = 45_000
/** 第一轮等表单出现的时间：SPA 在 `did-finish-load` 之后才画首屏（泛微 OA 实测 1~3 秒）。 */
const FIRST_FORM_WAIT_MS = 25_000
/** 之后每一轮（点了"下一步" / 提交之后）等页面变成下一个形态的时间。 */
const NEXT_FORM_WAIT_MS = 12_000
/** 提交之后给页面"变形态"的时间：登录成功 / 进二次验证 / 报错都会在这段时间里发生。 */
const AFTER_SUBMIT_WAIT_MS = 12_000
/** 最多走几轮（正常 1~3 轮；给 6 轮是留给"两步 + 二次验证"这种最长的链）。 */
const MAX_ROUNDS = 6
/** 验证码剩余有效期少于这么多时等下一格再填（免得填进去刚好过期）。 */
const TOTP_MIN_REMAINING_MS = 2_500


/**
 * 一键登录的**唯一实现**：`page_login` 工具与客户端点「登录」（intent）都调它。
 *
 * @param {{site?:string, submit?:boolean}} input `submit:false` 表示只填不点
 * @param {object} ctx 插件上下文（要凭据服务）
 * @param {object} hub 命令通道
 * @param {string} [dshHome]
 * @returns {Promise<object>} `{ok, step, reason, summary, site, url, title, submitted, needsHuman, steps, waitedMs}`
 */
export async function loginFlow(input, ctx, hub, dshHome = resolveDshHome()) {
  const began = Date.now()
  const steps = []
  const left = function () { return LOGIN_BUDGET_MS - (Date.now() - began) }
  const spent = function () { return Date.now() - began }
  const submit = input?.submit !== false
  const name = asText(input?.site)
  const secrets = []

  /** 统一的失败出口：卡在哪一步 + 原文原因，一句话说清。 */
  const fail = function (step, reason, extra) {
    return {
      ok: false,
      step,
      reason: scrub(reason, secrets),
      summary: `没登进去：卡在「${step}」——${scrub(reason, secrets)}`,
      steps,
      submitted: extra?.submitted === true,
      site: name,
      url: asText(extra?.url),
      title: asText(extra?.title),
      needsHuman: asText(extra?.needsHuman),
      waitedMs: spent(),
    }
  }
  /** 需要人接手（验证码 / 扫码 / 二次验证）：**不是失败**，是"下一步不在我这"。 */
  const handoff = function (step, needsHuman, reason, extra) {
    return {
      ok: false,
      step,
      reason: scrub(reason, secrets),
      summary: `要人接手：${step}——${scrub(reason, secrets)}`,
      steps,
      submitted: extra?.submitted === true,
      site: name,
      url: asText(extra?.url),
      title: asText(extra?.title),
      needsHuman,
      waitedMs: spent(),
    }
  }

  if (!name) return fail('读参数', '缺少 site 参数（站点名；page_sites 可以看有哪些）')
  steps.push(`站点：${name}`)

  // 站点以**本插件账本的 sites 段**为准；webvault 那边只再问一次 `loginHints`，拿不到就按启发式走
  const found = await readSiteForLogin(name, dshHome)
  if (!found.site) return fail('读站点', found.reason)
  const stored = found.site
  const legacy = await readLoginSite(name, dshHome)
  const site = {
    name: stored.name,
    url: normalizeUrl(stored.url) || normalizeUrl(legacy.site?.url ?? ''),
    username: stored.username || (legacy.site?.username ?? ''),
    notes: stored.note,
    loginHints: legacy.site ? legacy.site.loginHints : [],
  }
  if (!site.url) {
    return fail('读登录地址', `站点「${site.name}」的登录地址不可用（拿到 ${JSON.stringify(stored.url ?? '')}）——用 page_site_edit 改一个 http / https 地址`)
  }
  steps.push(`登录页：${site.url}（账号 ${site.username || '未存'}，提示 ${site.loginHints.length} 条）`)

  const secret = await readLoginSecret(ctx, site.name)
  if (secret.unavailable) return fail('读密码', '宿主没有 credentials 服务，密码读不出来（先把 DSH 的凭据服务装好）')
  if (secret.error) return fail('读密码', `凭据服务读取出错：${secret.error}`)
  if (secret.configured) secrets.push(secret.password)
  // 账号是必须的：验证码 / 扫码这些"人接手"的形态也要先把账号填好（要求：先把账号记住）
  if (!site.username) {
    return fail('读账号', `站点「${site.name}」没存账号：用 page_site_edit 重新 add 一次并带上 username（账号不是秘密，存在 library.json 里）`)
  }
  if (!secret.configured) {
    return fail('读密码', `站点「${site.name}」的密码未存：用 page_site_password {name:"${site.name}", password} 存一次（只进凭据服务）；webvault 里存过的老密码也认`)
  }
  steps.push(`密码：已从凭据服务取到（来源 ${secret.scope || '未知'}/<name>，不记录内容）`)

  // 二次验证的密钥（可选）：有就能自己算码；没有就停在验证页等人
  const totpSecret = await readSiteTotp(ctx, site.name)
  if (totpSecret.secret) secrets.push(totpSecret.secret)
  if (totpSecret.unavailable === true) steps.push('验证器密钥：宿主没有 credentials 服务，二次验证只能人工')
  else if (totpSecret.error) steps.push(`验证器密钥读取出错：${totpSecret.error}`)
  else steps.push(totpSecret.configured ? '验证器密钥：已存（二次验证能自己算码）' : '验证器密钥：未存（遇到二次验证会停下来等人）')

  /**
   * 1. 打开登录页 —— **但如果当前页已经就是这个站的登录页，就不重开**。
   *
   * 为什么：验证码那条路是"人填完验证码再调一次 page_login 继续提交"。`open` 会整页重载，
   * 人刚填好的验证码当场被清掉，于是永远提交不了（0.16.0 真机联调抓到）。
   * 判据只看两件事：**同一个 host** + 当前页已经探到登录形态（表单 / 验证码 / 二次验证 / 账号框）。
   */
  const originOf = function (value) {
    try {
      const parsed = new URL(String(value ?? ''))
      return ['http:', 'https:'].includes(parsed.protocol) ? parsed.host.toLowerCase() : ''
    } catch { return '' }
  }
  let rendered = null
  let reused = false
  if (hub && typeof hub.enqueue === 'function') {
    const pre = await probeState(hub, left)
    if (pre.ok) {
      const kind = classifyLoginState(pre.state).kind
      const sameHost = originOf(pre.state?.url) !== '' && originOf(pre.state.url) === originOf(site.url)
      if (sameHost && kind !== 'none' && kind !== 'unknown') {
        reused = true
        steps.push(`当前页已经是这个站的登录页（${kind}）：不重新打开，直接接着走——页面上已有的输入（比如刚填的验证码）不会被清掉`)
        rendered = { ok: true, state: { url: asText(pre.state?.url), title: asText(pre.state?.title), loading: false }, polls: 1 }
      }
    }
  }
  if (!reused) {
    const opened = await runPageCommand(hub, 'open', { url: site.url, newTab: false }, Math.max(1, Math.min(left(), OPEN_WAIT_MS)))
    if (opened.failed) return fail('打开登录页', opened.summary)
    steps.push(`open 完成：${asText(opened.value?.url) || site.url}`)
    // 2. 再补一次渲染确认（SPA 在 did-finish-load 之后才画首屏）
    rendered = await waitRendered(hub, left)
    if (!rendered.ok) {
      return fail('等渲染', `打开之后 ${rendered.polls} 次轮询都没读到非空地址（最后一次 url=${asText(rendered.state?.url) || '空'}）`)
    }
  }
  steps.push(`页面就绪：${asText(rendered.state?.url)}${asText(rendered.state?.title) ? `｜${asText(rendered.state.title)}` : ''}`)

  let currentUrl = asText(rendered.state?.url) || site.url
  let currentTitle = asText(rendered.state?.title)
  /** 这次已经点过提交没有（决定"没有登录框"是成功还是不用登录）。 */
  let submitted = false
  let round = 0
  let lastKind = ''
  let lastWhy = ''
  const passwordSelectors = [...hintSelectors(site.loginHints, 'password'), ...PASSWORD_SELECTORS]

  /**
   * 账号栏的候选选择器：**人写的提示 → 页面探测给出的（最准，已排除密码/验证码框）→ 兜底启发式**。
   * 顺序不能反：0.16.0 真机抓到过 `input[name*="user" i]` 先命中 `name="userpassword"` 的密码框，
   * 结果账号被填进密码栏、登录必然失败。
   */
  const usernameCandidates = function (state) {
    const out = [...hintSelectors(site.loginHints, 'username')]
    for (const selector of (Array.isArray(state?.username?.selectors) ? state.username.selectors : [])) {
      if (selector && !out.includes(selector)) out.push(selector)
    }
    for (const selector of USERNAME_SELECTORS) if (!out.includes(selector)) out.push(selector)
    return out
  }

  /** 填账号（幂等：多轮登录时重复填一遍同样的值无害）。 */
  const fillUsername = async function (state) {
    const typedUser = await typeInto(hub, usernameCandidates(state), site.username, left)
    if (typedUser.ok) steps.push(`账号已填入：${typedUser.selector}`)
    return typedUser
  }
  const fillPassword = async function () {
    const typedPass = await typeInto(hub, passwordSelectors, secret.password, left)
    if (typedPass.ok) steps.push(`密码已填入：${typedPass.selector}`)
    return typedPass
  }
  /** 点页面上"写着登录"的那个按钮（可见性 + 文字分，见 `login-form.js` 的 `markLoginButton`）。 */
  const clickLoginButton = async function (beforeUrl) {
    const hintedButtons = await filterVisibleSelectors(hub, hintSelectors(site.loginHints, 'button'), left, runStep)
    const marked = await markLoginButton(hub, left, runStep)
    const candidates = []
    for (const selector of hintedButtons) candidates.push({ selector, label: `提示里的 ${selector}` })
    if (marked.ok) candidates.push({ ref: 'e900', label: `写着「${marked.text}」的 ${marked.tag}（可见，分值 ${marked.score}）` })
    // 兜底：按文字再点一次（有些站的主按钮不是 button / 没有 type=submit）
    const fallbacks = await filterVisibleSelectors(hub, SUBMIT_SELECTORS, left, runStep)
    for (const selector of fallbacks) candidates.push({ selector, label: `兜底的 ${selector}` })
    let verdict = null
    let attempts = 0
    let clickReason = ''
    let pageError = ''
    for (const candidate of candidates) {
      // 0.16.0：最多点 **2** 次（主登录按钮 + 一个兜底），且**页面上出现明确报错就立刻停**。
      // 以前最多点 3 次：密码错的时候会在登录页上连点三次，真站很可能因此锁账号 / 触发风控。
      if (left() <= 0 || attempts >= 2) break
      const args = candidate.ref ? { ref: candidate.ref } : { selector: candidate.selector }
      const outcome = await runStep(hub, 'click', args, left)
      if (!stepOk(outcome)) {
        clickReason = outcome.failed === true ? outcome.summary : String(outcome.value?.reason ?? '')
        continue
      }
      attempts += 1
      steps.push(`已点登录：${candidate.label}`)
      verdict = await judgeAfterSubmit(hub, beforeUrl, left, 3_500)
      if (verdict.ok) break
      // 页面已经明说"账号或密码不对"：再点别的按钮只会多错一次
      const probe = await probeState(hub, left)
      pageError = detectLoginError(probe.state?.text)
      if (pageError) break
    }
    if (attempts === 0) {
      // 兜底：按钮上写着"登录/登入/sign in"但既不是 button 也不是 submit
      const byText = await clickByText(hub, ['^(登录|登入|登陆|立即登录|登录系统)$', '登录|登入|sign ?in|log ?in'], left)
      if (byText.ok) {
        attempts += 1
        steps.push(`已点登录：写着「${byText.text}」的按钮（按文字点）`)
        verdict = await judgeAfterSubmit(hub, beforeUrl, left, 3_500)
      } else if (!clickReason) {
        clickReason = byText.reason
      }
    }
    return { attempts, verdict, clickReason, pageError }
  }

  /**
   * 页面已经没有登录形态了（账号框 / 密码框 / 验证码框都不在）：**提交过 = 成功**，
   * 没提交过 = "本来就不需要登录"。两种结论分开说，别把"没让我登录"说成"登录成功"。
   */
  const finishWithoutForm = async function () {
    await rememberVisit(currentUrl, currentTitle, dshHome)
    await pushLibraryQuietly(ctx, hub)
    steps.push(`页面：${currentUrl}｜${currentTitle}`)
    if (submitted) {
      return {
        ok: true,
        step: '完成',
        reason: '',
        summary: `登录成功：${currentUrl}${currentTitle ? `｜${currentTitle}` : ''}（判据：提交之后页面上没有登录框了）`,
        steps,
        submitted: true,
        site: site.name,
        url: currentUrl,
        title: currentTitle,
        needsHuman: '',
        waitedMs: spent(),
      }
    }
    return {
      ok: true,
      step: '完成（不用登录）',
      reason: '',
      summary: `不用登录：${currentUrl}${currentTitle ? `｜${currentTitle}` : ''} 上没有登录表单（账号框 / 密码框 / 验证码框都没有）——`
        + '这个站已经是登录态，或者这个地址不需要登录',
      steps,
      submitted: false,
      site: site.name,
      url: currentUrl,
      title: currentTitle,
      needsHuman: '',
      waitedMs: spent(),
    }
  }

  while (round < MAX_ROUNDS) {
    round += 1
    if (left() <= 0) return fail('预算', `${Math.round(LOGIN_BUDGET_MS / 1000)} 秒预算用完了，还没走完（第 ${round} 轮）`, { url: currentUrl, title: currentTitle })
    const budget = round === 1 ? FIRST_FORM_WAIT_MS : NEXT_FORM_WAIT_MS
    const got = await waitForState(hub, left, budget, function (state) {
      const kind = classifyLoginState(state).kind
      if (kind === 'unknown') return false
      // 提交之后：任何**确定**的形态（包括"没有登录框了"）都算"页面变了"，立刻判定，
      // 不再把"登录成功"也当成"表单还没出现"白等满 12 秒（0.16.0 联调时确实白等了）。
      if (submitted) return true
      return kind !== 'none'
    })
    const state = got.state
    const classified = classifyLoginState(state)
    lastKind = classified.kind
    lastWhy = classified.why
    if (state) {
      currentUrl = asText(state.url) || currentUrl
      currentTitle = asText(state.title) || currentTitle
    }
    if (!got.ok) {
      // 页面这一轮没有等到"登录形态"。两种可能：真没有登录框（结束） / 表单一直没画出来（失败）
      if (classified.kind === 'none') return finishWithoutForm()
      return fail(
        `等登录表单（第 ${round} 轮）`,
        `等了 ${Math.round(got.waitedMs / 1000)} 秒、扫了 ${got.polls} 次，页面还是没出现登录表单`
          + `${got.reason ? `（最后一次扫描的原文：${got.reason}）` : ''}——登录页可能没渲染出来，或者这个地址不是登录页`,
        { url: currentUrl, title: currentTitle },
      )
    }
    steps.push(`第 ${round} 轮：${classified.kind}（${classified.why}）`)

    // 提交之后再到"没有登录框"这一档：这就是成功。**必须在这里也判一次**——
    // 0.16.0 联调抓到过：两步登录走完落 success 页，`waitForState` 因为"提交过"提前返回 ok，
    // 于是绕过了上面 `!got.ok` 里的成功分支，一路掉到"认不出的登录页"（报错但页面明明已经进去了）。
    if (classified.kind === 'none') return finishWithoutForm()

    // 提交过一轮之后又回到"标准表单"：说明没进去（密码错 / 要验证码 / 被风控）。
    // 这里**不再重复提交**——真站连点登录会锁账号。
    if (submitted && classified.kind === 'form') {
      const error = detectLoginError(state?.text)
      return fail(
        '点登录之后',
        `${error ? `还停在登录页，页面上写着「${error}」` : '点了之后仍然停在登录页（密码框还在）'}——`
          + '账号 / 密码多半不对，或者这个站要图形验证码 / 扫码 / 二次验证（可以用 page_show 摆到人眼前接手）',
        { url: currentUrl, title: currentTitle, submitted: true },
      )
    }

    // ---- 形态 1：有密码框（标准登录；或两步登录的第二步）
    if (classified.kind === 'form') {
      if (state.username?.visible > 0) {
        const typedUser = await fillUsername(state)
        if (!typedUser.ok) return fail('填账号', `${typedUser.reason}（试过 ${typedUser.tried.join(' / ')}）`, { url: currentUrl, title: currentTitle })
      }
      const typedPass = await fillPassword()
      if (!typedPass.ok) return fail('填密码', `${typedPass.reason}（试过 ${typedPass.tried.join(' / ')}）`, { url: currentUrl, title: currentTitle })
      const remember = await tickRememberBoxes(hub, state, left)
      if (remember.checked.length > 0) steps.push(`已勾「记住账号 / 自动登录」：${remember.checked.join('、')}`)
      if (!submit) {
        await pushLibraryQuietly(ctx, hub)
        return {
          ok: true,
          step: '完成（未提交）',
          reason: '',
          summary: `已填好账号和密码，没有点登录（submit:false）——现在在 ${currentUrl}；要提交请再调一次 page_login 不带 submit:false`,
          steps,
          submitted: false,
          site: site.name,
          url: currentUrl,
          title: currentTitle,
          needsHuman: '',
          waitedMs: spent(),
        }
      }
      const clicked = await clickLoginButton(currentUrl)
      if (clicked.attempts === 0) {
        return fail('点登录', `没找到能点的登录按钮${clicked.clickReason ? `（最后一次尝试的原文：${clicked.clickReason}）` : ''}`, { url: currentUrl, title: currentTitle })
      }
      if (clicked.pageError) {
        return fail('点登录之后', `页面上写着「${clicked.pageError}」——账号 / 密码不对，或者这个站要验证码 / 二次验证`, { url: currentUrl, title: currentTitle, submitted: true })
      }
      submitted = true
      // 等页面变形态（成功 / 进二次验证 / 报错都在这段时间里）
      const settled = await waitForState(hub, left, AFTER_SUBMIT_WAIT_MS, function (next) {
        const kind = classifyLoginState(next).kind
        // 页面上已经写出报错（"账号或密码不正确"）也算"变了"：不必再等满 12 秒
        return kind !== 'unknown' && (kind !== 'form' || detectLoginError(next?.text) !== '')
      })
      if (!settled.ok && settled.state) {
        // 还停在表单上：先看页面上有没有明确的报错（密码不对 / 账号不对 / 验证码过期）
        const error = detectLoginError(settled.state.text)
        if (error) return fail('点登录之后', `还停在登录页，页面上写着「${error}」——多半是账号 / 密码不对，或者这个站要验证码 / 二次验证`, { url: currentUrl, title: currentTitle, submitted: true })
        return fail(
          '点登录之后',
          `点了之后等了 ${Math.round(settled.waitedMs / 1000)} 秒仍是登录页（密码框还在；url=${currentUrl}${currentTitle ? `，标题=${currentTitle}` : ''}）——`
            + '多半是账号 / 密码不对，或者这个站要图形验证码 / 扫码 / 二次验证（可以用 page_show 摆到人眼前接手）',
          { url: currentUrl, title: currentTitle, submitted: true },
        )
      }
      continue
    }

    // ---- 形态 2：有密码框 + 验证码
    if (classified.kind === 'captcha') {
      const typedUser = state.username?.visible > 0 ? await fillUsername(state) : { ok: true }
      const typedPass = await fillPassword()
      const remember = await tickRememberBoxes(hub, state, left)
      if (remember.checked.length > 0) steps.push(`已勾「记住账号 / 自动登录」：${remember.checked.join('、')}`)
      if (!typedUser.ok || !typedPass.ok) {
        return fail('填验证码登录表单', `${typedUser.reason || typedPass.reason || '账号 / 密码那一栏没填进去'}`, { url: currentUrl, title: currentTitle })
      }
      // 验证码框已经被填好了（人过完了 / 站点自己填的）：这时才继续提交
      if (state.captcha?.inputFilled === true) {
        steps.push('验证码框里已经有值了：继续提交')
        const clicked = await clickLoginButton(currentUrl)
        if (clicked.attempts > 0) {
          submitted = true
          continue
        }
      }
      const signals = Array.isArray(state.captcha?.signals) && state.captcha.signals.length > 0
        ? `（${state.captcha.signals.slice(0, 2).join(' / ')}）`
        : ''
      return handoff(
        '图形验证码',
        'captcha',
        `账号与密码已经填好，没有点登录：这个站要验证码${signals}。`
          + '请用 page_show 把页面摆到眼前，填完验证码点登录（或在验证码已填好的情况下再调一次 page_login，它会直接提交）',
        { url: currentUrl, title: currentTitle },
      )
    }

    // ---- 形态 3：两步登录的第一步（只有账号框）
    if (classified.kind === 'username-only') {
      const typedUser = await fillUsername(state)
      if (!typedUser.ok) return fail('填账号', `${typedUser.reason}（试过 ${typedUser.tried.join(' / ')}）`, { url: currentUrl, title: currentTitle })
      const remember = await tickRememberBoxes(hub, state, left)
      if (remember.checked.length > 0) steps.push(`已勾「记住账号」：${remember.checked.join('、')}`)
      const next = await clickByText(hub, ['^(下一步|继续|next|→|›)$', '下一步|继续|next'], left)
      if (!next.ok) {
        return handoff(
          '两步登录',
          'two-step',
          `账号已填好，但页面上没有"下一步 / 继续"按钮：这个站可能要先选账号 / 输手机号验证。`
            + '请用 page_show 接手，或者人工登录一次让插件记下会话',
          { url: currentUrl, title: currentTitle },
        )
      }
      steps.push(`已点「${next.text}」进入下一步`)
      continue
    }

    // ---- 形态 4：二次验证（身份验证器 / 短信 / 邮箱验证码）
    if (classified.kind === 'otp') {
      if (!totpSecret.secret) {
        const signals = Array.isArray(state.otp?.signals) && state.otp.signals.length > 0
          ? `（${state.otp.signals.slice(0, 2).join(' / ')}）`
          : ''
        return handoff(
          '二次验证',
          'otp',
          `账号密码已通过，这个站要二次验证码${signals}。`
            + '如果是身份验证器（TOTP）那种 6 位数字：把密钥存一次就能自动填——'
            + `page_site_totp {site:"${site.name}", secret:"..."}（也可以直接贴 otpauth:// 链接）。`
            + '如果是短信 / 邮箱验证码：只能用 page_show 接手填',
          { url: currentUrl, title: currentTitle, submitted: true },
        )
      }
      const window = totpWithWindow(totpSecret.secret)
      if (window.remainingMs < TOTP_MIN_REMAINING_MS) {
        steps.push(`验证码只剩 ${Math.round(window.remainingMs / 1000)} 秒就过期，等下一格再填`)
        await new Promise(function (resolve) { setTimeout(resolve, window.remainingMs + 300) })
      }
      const code = totpWithWindow(totpSecret.secret).code
      const selectors = []
      if (asText(state.otp?.selector)) selectors.push(asText(state.otp.selector))
      selectors.push('input[autocomplete="one-time-code"]', 'input[name*="otp" i]', 'input[name*="code" i]', 'input[maxlength="6"]', 'input[type="tel"]')
      const typedOtp = await typeInto(hub, selectors, code, left)
      if (!typedOtp.ok) {
        return fail('填二次验证码', `${typedOtp.reason}（试过 ${typedOtp.tried.join(' / ')}；验证器密钥是对的，但页面上没找到能填的地方）`, { url: currentUrl, title: currentTitle, submitted: true })
      }
      steps.push(`二次验证码已填入：${typedOtp.selector}（由验证器密钥算出，不记录内容）`)
      const next = await clickByText(hub, ['^(验证|确认|提交|继续|下一步|verify|continue|submit|sign ?in)$'], left)
      if (!next.ok) {
        const clicked = await clickLoginButton(currentUrl)
        if (clicked.attempts === 0) {
          return handoff('二次验证', 'otp', `验证码已填好，但页面上没找到提交按钮（${next.reason}）：请用 page_show 接手点一下`, { url: currentUrl, title: currentTitle, submitted: true })
        }
      } else {
        steps.push(`已点「${next.text}」提交验证码`)
      }
      submitted = true
      await waitForState(hub, left, AFTER_SUBMIT_WAIT_MS, function (next) {
        const kind = classifyLoginState(next).kind
        return kind !== 'otp' && kind !== 'unknown'
      })
      continue
    }

    // ---- 形态 5：扫码
    if (classified.kind === 'qr') {
      return handoff(
        '扫码登录',
        'qr',
        '这个站要扫码：插件不代扫码。用 page_show 把页面摆到眼前扫一下，登录态会被 cookie 仓库存下来，下次打开就是登录着的',
        { url: currentUrl, title: currentTitle },
      )
    }

    // ---- 兜底：认不出的形态
    return handoff(
      '认不出的登录页',
      '',
      `页面既没有密码框也没有验证码 / 扫码（${lastWhy || lastKind}）：请用 page_snapshot 看一眼，或 page_show 接手`,
      { url: currentUrl, title: currentTitle },
    )
  }

  return fail('轮次用完了', `走了 ${MAX_ROUNDS} 轮还没登进去（最后一轮形态：${lastKind || '未知'}——${lastWhy || '没有依据'}）`, { url: currentUrl, title: currentTitle, submitted })
}
