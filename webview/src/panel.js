/**
 * 探针的宿主半边：把 `poll` / `report` 暴露成**客户端能远程调用**的 typert 服务。
 *
 * 写法照本项目已验证的 `src/panel.js`（这是本项目唯一验证过
 * "静态客户端包能调宿主"的样板）：
 *   宿主：`ctx.typert.register({ package, face:'host', invocations, model })` 声明接口，
 *         `ctx.reflect.provide('webviewProbe', service)` 把实现挂上去；
 *   客户端：`ctx.remote.$mount(REMOTE)` 后 `ctx.inject(['remote.webviewProbe'])` 拿到它。
 *
 * 两条硬约定：
 *   1. 两侧描述符**一一对应**（id / service / namespace / method / 参数名）；
 *   2. `typertRemote` 绑定**必须带**，否则网关回 `gateway/binding-invalid`，方法一行都跑不到。
 *
 * 服务方法返回**裸的业务值**，失败就 throw 带 `code` 的 Error —— 信封由网关加，
 * 宿主半边**绝不**自己再包一层（git-backup 真机踩过："保存成功但字段全空"）。
 *
 * 0.5.0 起 `report` 多认出一种东西：**意图**（`value.intent`）。
 * 客户端只能收命令、不能主动调宿主，所以"人点了界面上的「登录」"这种反向请求走 `report`：
 * `report({ id:'intent-login-<时间戳>', ok:true, value:{ intent:'login', site:'oa' } })`。
 * 它**不是命令结果**（没有对应的入队命令），所以不交给 `hub.report` 记账，而是接住去执行
 * 与 `page_login` **完全同一份实现**（`loginFlow`），结果用 `notice` + `library` 两条命令送回界面。
 *
 * 0.6.0 再认两种**站点管理**意图（抽屉里拖动排序 / 点 × 删除）：
 *   - `{ intent:{ cmd:'siteMove', args:{ name, toIndex } } }` → `sites-store.js` 的 `sitesEdit('move', …)`；
 *   - `{ intent:{ cmd:'siteRemove', args:{ name } } }`  → `sitesEdit('remove', …)`。
 * 落盘之后推一次 `library`（带新的 `sitesVersion`，界面据此重画），再推一条 `notice` 说清结果；
 * 失败也推 `notice` 带原文——**绝不静默吞掉**（否则界面上的行会"自己跳回去"，没人知道为什么）。
 *
 * 0.7.0 又多两种（右键菜单 / 内联添加表单发起的）：
 *   - `{ intent:{ cmd:'siteAdd', args:{ name, url, username } } }` → `sitesEdit('add', …)`；
 *   - `{ intent:{ cmd:'siteLogout', args:{ site } } }` → `site-logout.js` 的 `clearSitePassword`（与工具同一份实现）。
 * 客户端点完菜单项只等这一条 `notice` 出结果，所以这两种**必须有回音**，成功失败都推。
 *
 * 0.8.1 再认一种：**抽屉里点站点行**（`{ intent:{ cmd:'openSite', args:{ name } } }`）。
 * 以前这是客户端自己 `createTab(url)` + 发 `login` 意图，选账户 / 库数据是否已到全靠时机，
 * 于是"宿主 `page_open` 那条路能用、抽屉点了却停在登录页"——两条路径不同源。现在客户端只发意图，
 * 宿主按站点名取 url 后调 `tools.js` 的 `openPageWithSession`——**与 `page_open` 是同一个函数**，
 * 打开 / 记访问 / 会话恢复 / 恢复不了就自动登录这一整套只有一份。
 *
 * 0.10.0 又多两种，都归 CDP 载体（真 Chrome + 持久 profile，见 `src/cdp-browser.js`）：
 *   - `{ intent:{ cmd:'cdpInput', args:{ kind:'click'|'wheel'|'type'|'key', … } } }` → 画布上的点按转发给 Chrome；
 *   - `{ intent:{ cmd:'cdpMode', args:{ on } } }` → 抽屉里那个开关（开 = 拉 Chrome + 起串流，关 = 只停串流）。
 * 两者**立刻回应**（客户端 report 只等 5 秒），真正的活在后台跑，失败推 `notice` 带原文。
 */
import { favoritesWrite, pushLibraryQuietly, readLibrary } from './library.js'
import { beginLogin, endLogin } from './login-gate.js'
import { loginFlow, pushNotice } from './login.js'
import { runPageCommand } from './runner.js'
import { captureAfterLogin } from './session-resume.js'
import { clearSitePassword, LOGOUT_COOKIE_NOTE } from './site-logout.js'
import { readSiteForLogin, sitesEdit } from './sites-store.js'
import { openPageWithSession } from './tools.js'

/**
 * 这条报告是不是客户端"我刚挂上"的 boot 报告（`client.js` 在 `ctx.inject(['remote.webviewProbe'])` 就绪后、
 * 挂长轮询之前会先交一条 `{ id:'boot-…', value:{ stage:'client-mounted', … } }`）。
 *
 * 认它是因为**它已经是既有通道的一部分**：客户端每次重建（页面刷新 / 热重载）都会发一条，
 * 正好可以拿它当"客户端就绪"这个时机——不必新造事件名，也不必给 typert 加新方法。
 */
function isClientBootReport(value) {
  return value !== null && typeof value === 'object' && value.stage === 'client-mounted'
}

/**
 * 把 `report` 里交上来的意图抹成 `{cmd, args}`；不是意图就返回 `null`。
 *
 * 认**两种**写法，因为两侧的约定先后到了两次：
 *   - 客户端实际发的：`{ intent: { cmd:'login', args:{ site:'oa' } } }`（`client.js` 的 sendIntent）；
 *   - 文档里先约定的：`{ intent:'login', site:'oa' }` / `{ intent:'favorite', url:'…' }`。
 * 两种都认，客户端就不用为了对齐宿主再改一次（写死在一边的协议才是会漂的那种）。
 *
 * @param {unknown} value `report` 的 `value`
 * @returns {null|{cmd:string, args:object}}
 */
function normalizeIntent(value) {
  const raw = value && typeof value === 'object' ? value.intent : undefined
  if (typeof raw === 'string') {
    const cmd = raw.trim().toLowerCase()
    if (!cmd) return null
    return { cmd, args: { site: value.site, url: value.url } }
  }
  if (raw && typeof raw === 'object') {
    const cmd = String(raw.cmd ?? '').trim().toLowerCase()
    if (!cmd) return null
    const args = raw.args && typeof raw.args === 'object' ? raw.args : {}
    return { cmd, args }
  }
  return null
}

/** 远程命名空间：客户端 `client.js` 里的 NS 必须与它一致。 */
export const PANEL_NAMESPACE = 'webviewProbe'

/** 包名：描述符 id 的前缀。 */
export const PANEL_PACKAGE = 'dsh-plugin-webview'

/**
 * 给手写服务挂上网关要求的 `typertRemote` 绑定（`@deepseek-ai/dsh-api-gateway`
 * 的 `validateBinding()` 会在方法执行**之前**读它）。
 *
 * @param {object} service 传给 `ctx.reflect.provide()` 的那个对象
 * @param {string} [namespace] 远程命名空间
 * @returns {object} 同一个对象（已带绑定）
 */
export function bindPanelService(service, namespace = PANEL_NAMESPACE) {
  if (!service || typeof service !== 'object') throw new TypeError('bindPanelService: service must be an object')
  if (service.typertRemote !== undefined) return service
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: namespace, namespace }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return service
}

/** 宿主侧的调用描述符。**与 client.js 的 REMOTE.descriptors 逐字段一致**。 */
export function panelInvocations() {
  const descriptor = (method, parameters) => Object.freeze({
    id: `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${method}`,
    service: PANEL_NAMESPACE,
    namespace: PANEL_NAMESPACE,
    method,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(parameters.map((name) => Object.freeze({
      name,
      wire: name,
      source: 'json',
      codec: Object.freeze({ mode: 'src-json' }),
    }))),
    result: Object.freeze({ mode: 'src-json' }),
  })

  return Object.freeze([
    // 长轮询：宿主挂住这个调用，命令一到立刻返回；超时回 null
    descriptor('poll', ['waitMs']),
    descriptor('report', ['report']),
  ])
}

/**
 * 造面板服务。
 *
 * - `poll()` 交一条待执行命令 `{ id, cmd, args }`，没有就交 `null`；
 * - `report({ id, ok, value, error })` 记账（并把等待中的工具唤醒）；
 *   若 `value.intent` 存在则按"意图"处理（见文件头），不进记账。
 */
export function createPanelService({ hub, ctx }) {
  const guard = (method, fn) => async (...args) => {
    try {
      return await fn(...args)
    } catch (error) {
      const message = String(error?.message ?? error)
      const failure = new Error(`${method} 失败：${message}`)
      failure.code = typeof error?.code === 'string' && error.code ? error.code : 'exception'
      throw failure
    }
  }

  // 0.8.0：登录闸从"这个闭包里的一个布尔"提到 `login-gate.js`——打开站点时的会话恢复
  // 与 `page_login` 工具也会跑 `loginFlow`，三处必须共用同一把闸，否则它们会互相抢同一个页面。

  /**
   * 接住客户端点「登录」的意图。
   *
   * 立刻回应（客户端的 `safeReport` 只等 5 秒，60 秒的登录不能塞进回包里），
   * 登录本身在后台跑：结果用 `notice` 送回界面，成功后 `loginFlow` 内部还会推一次 `library`。
   */
  async function acceptLoginIntent(input, site) {
    const id = typeof input?.id === 'string' ? input.id : ''
    const name = String(site ?? '').trim()
    if (!name) {
      await pushNotice(hub, '登录请求缺少站点名（意图需要 site）', 'error')
      return { recorded: true, id, intent: 'login', accepted: false, reason: '缺少 site' }
    }
    // 0.14.0：站点设了 `autofill:"off"` 表示禁止插件介入该站登录——**客户端这条意图也不例外**。
    // 否则 `off` 只关掉了自动填充，页面一落地仍会被这条例意图自动登进去（真机实测会发生）。
    const found = await readSiteForLogin(name).catch(function () { return { site: null } })
    const mode = found?.site ? (String(found.site.autofill ?? '').trim() || 'fill') : ''
    if (mode === 'off' || mode === 'fill') {
      // `fill` 也一样：**只有 submit 档才自动点击登录按钮**。这条意图会走 loginFlow 并提交，
      // 所以 fill 档下它必须让位给"填好，人自己点"。
      await pushNotice(
        hub,
        mode === 'off'
          ? `「${name}」设了自动填充 off：这次不自动登录（要登录请手动 page_login，或把该站改回 fill / submit）`
          : `「${name}」设了自动填充 fill：已帮你填好账号密码，但不会替你点登录（要自动登录把该站改成 submit）`,
        'info',
      )
      return { recorded: true, id, intent: 'login', accepted: false, site: name, reason: `该站设了 autofill:"${mode}"，不自动提交` }
    }
    const taken = beginLogin(name, 'intent')
    if (taken.ok !== true) {
      await pushNotice(hub, `已经在登录「${taken.holder.site || name}」了（来源 ${taken.holder.source}），这次请求先忽略`, 'error')
      return { recorded: true, id, intent: 'login', accepted: false, reason: '上一条登录还在跑' }
    }
    void (async function () {
      try {
        const result = await loginFlow({ site: name, submit: true }, ctx, hub)
        // 0.8.0：登录成功**顺手存会话快照**（`page_login` 那边同样在成功后存一次）。
        // 存不上只加一句说明，绝不影响"登录成功"这个结论。
        const session = result.ok === true ? await captureAfterLogin(hub, result.site || name) : null
        const sessionNote = session === null
          ? ''
          : (session.ok === true
            ? `；会话快照已存（cookie ${Number(session.cookieCount ?? 0)} 条 / storage ${Number(session.storageCount ?? 0)} 项）`
            : `；会话快照没存成（${session.reason ?? '未知原因'}）`)
        await pushNotice(
          hub,
          result.ok === true
            ? `登录成功：${result.url || name}${result.title ? `｜${result.title}` : ''}${sessionNote}`
            : `登录失败：${result.reason || result.summary}`,
          result.ok === true ? 'info' : 'error',
        )
      } catch (error) {
        await pushNotice(hub, `登录流程异常：${error?.message ?? error}`, 'error')
      } finally {
        endLogin(taken.ticket)
      }
    })()
    return { recorded: true, id, intent: 'login', accepted: true, site: name }
  }

  /**
   * 接住抽屉里那颗 ☆ / ★ 的意图：**同一个 url 来回切**（已在收藏里就取消，否则收藏）。
   *
   * 客户端只发 `{ cmd:'favorite', args:{ url } }`，没说是加还是删——那就按"标记是有价值的"
   * 这条语义判：点一下是收藏，再点一下是取消。判据取自账本本身，不猜界面状态。
   */
  async function acceptFavoriteIntent(input, url) {
    const id = typeof input?.id === 'string' ? input.id : ''
    const target = String(url ?? '').trim()
    if (!target) {
      await pushNotice(hub, '收藏请求缺少 url', 'error')
      return { recorded: true, id, intent: 'favorite', accepted: false, reason: '缺少 url' }
    }
    const library = await readLibrary()
    const exists = library.favorites.some(function (item) { return item.url === target })
    const written = await favoritesWrite(exists ? 'remove' : 'add', { url: target })
    await pushLibraryQuietly(ctx, hub)
    await pushNotice(
      hub,
      written.ok === true
        ? (exists ? `已取消收藏：${target}` : `已收藏：${target}`)
        : `收藏没成功：${written.reason ?? '未知原因'}`,
      written.ok === true ? 'info' : 'error',
    )
    return {
      recorded: true,
      id,
      intent: 'favorite',
      accepted: true,
      action: exists ? 'remove' : 'add',
      ok: written.ok === true,
    }
  }

  /**
   * 接住抽屉里**拖动排序**的意图：`{ cmd:'siteMove', args:{ name, toIndex } }`。
   *
   * 落盘的实现与 `page_site_edit {action:"move"}` 是同一个（`sitesEdit`），
   * 所以"越界夹到合法范围 / 移动后重排 order"这些语义只有一份。
   */
  async function acceptSiteMoveIntent(input, args) {
    const id = typeof input?.id === 'string' ? input.id : ''
    const name = String(args?.name ?? '').trim()
    if (!name) {
      await pushNotice(hub, '移动站点缺少站点名（意图需要 args.name）', 'error')
      return { recorded: true, id, intent: 'siteMove', accepted: false, reason: '缺少 name' }
    }
    const moved = await sitesEdit('move', { name, toIndex: args?.toIndex })
    await pushLibraryQuietly(ctx, hub)
    await pushNotice(
      hub,
      moved.ok !== true
        ? `移动没成功：${moved.reason ?? '未知原因'}`
        : (moved.changed === true
          ? `已把「${moved.name}」移到第 ${Number(moved.toIndex) + 1} 位`
          : `「${moved.name}」本来就在第 ${Number(moved.toIndex) + 1} 位`),
      moved.ok === true ? 'info' : 'error',
    )
    return {
      recorded: true,
      id,
      intent: 'siteMove',
      accepted: true,
      ok: moved.ok === true,
      name: moved.name ?? name,
      toIndex: Number.isFinite(Number(moved.toIndex)) ? Number(moved.toIndex) : null,
    }
  }

  /**
   * 接住抽屉里**点 × 删除**的意图：`{ cmd:'siteRemove', args:{ name } }`。
   *
   * "本来就没有"不是错误（与 `page_site_edit {action:"remove"}` 同一口径），
   * 但界面上要看见这句话——否则人会以为点了没反应。
   */
  async function acceptSiteRemoveIntent(input, args) {
    const id = typeof input?.id === 'string' ? input.id : ''
    const name = String(args?.name ?? '').trim()
    if (!name) {
      await pushNotice(hub, '删除站点缺少站点名（意图需要 args.name）', 'error')
      return { recorded: true, id, intent: 'siteRemove', accepted: false, reason: '缺少 name' }
    }
    const removed = await sitesEdit('remove', { name })
    await pushLibraryQuietly(ctx, hub)
    await pushNotice(
      hub,
      removed.ok !== true
        ? `删除没成功：${removed.reason ?? '未知原因'}`
        : (removed.removed === true ? `已删除「${removed.name ?? name}」` : `本来就没有站点「${name}」`),
      removed.ok === true ? 'info' : 'error',
    )
    return {
      recorded: true,
      id,
      intent: 'siteRemove',
      accepted: true,
      ok: removed.ok === true,
      name: removed.name ?? name,
      removed: removed.removed === true,
    }
  }

  /**
   * 接住内联添加表单的意图：`{ cmd:'siteAdd', args:{ name, url, username } }`（0.7.0）。
   *
   * 落盘实现与 `page_site_edit {action:"add"}` 是同一个（`sitesEdit`），所以"重名报错 /
   * 缺 url 报错"的语义只有一份。失败**也推 notice**：表单那边只等这一条回音，
   * 静默等于让人以为没点上。
   */
  async function acceptSiteAddIntent(input, args) {
    const id = typeof input?.id === 'string' ? input.id : ''
    const name = String(args?.name ?? '').trim()
    if (!name) {
      await pushNotice(hub, '添加站点缺少站点名（意图需要 args.name）', 'error')
      return { recorded: true, id, intent: 'siteAdd', accepted: false, reason: '缺少 name' }
    }
    const added = await sitesEdit('add', {
      name,
      url: args?.url,
      username: args?.username,
      note: args?.note,
    })
    await pushLibraryQuietly(ctx, hub)
    await pushNotice(
      hub,
      added.ok !== true
        ? `添加没成功：${added.reason ?? '未知原因'}`
        : `已添加站点「${added.name ?? name}」`,
      added.ok === true ? 'info' : 'error',
    )
    return {
      recorded: true,
      id,
      intent: 'siteAdd',
      accepted: true,
      ok: added.ok === true,
      name: added.name ?? name,
      sitesVersion: Number.isFinite(Number(added.sitesVersion)) ? Number(added.sitesVersion) : 0,
    }
  }

  /**
   * 接住右键菜单「解除登录」的意图：`{ cmd:'siteLogout', args:{ site } }`（0.7.0）。
   *
   * 与 `page_site_logout` 调的是**同一个** `clearSitePassword`：只删本插件那条密码，
   * 网站 cookie 清不了这件事由 `LOGOUT_COOKIE_NOTE` 统一说清（成功那条 notice 必须带上它，
   * 否则人会以为"点了就退出了"）。
   */
  async function acceptSiteLogoutIntent(input, args) {
    const id = typeof input?.id === 'string' ? input.id : ''
    // 客户端两种字段名都在用（文档里叫 site，别处叫 name），两个都认
    const name = String(args?.site ?? args?.name ?? '').trim()
    if (!name) {
      await pushNotice(hub, '解除登录缺少站点名（意图需要 args.site）', 'error')
      return { recorded: true, id, intent: 'siteLogout', accepted: false, reason: '缺少 site' }
    }
    const cleared = await clearSitePassword(ctx, name)
    await pushLibraryQuietly(ctx, hub)
    let text
    if (cleared.ok !== true) {
      text = `解除登录没成功：${cleared.reason ?? '未知原因'}`
    } else if (cleared.cleared === true) {
      text = `已清除本机保存的密码「${cleared.name ?? name}」；${LOGOUT_COOKIE_NOTE}`
    } else {
      // 原因自己常常以「。」结尾，拼上提醒前先削掉尾部标点，免得出现「。；」
      const reason = String(cleared.reason || '本来就没存').replace(/[。；;，,\s]+$/u, '')
      text = `「${cleared.name ?? name}」没有可清的本机密码：${reason}；${LOGOUT_COOKIE_NOTE}`
    }
    await pushNotice(hub, text, cleared.ok === true ? 'info' : 'error')
    return {
      recorded: true,
      id,
      intent: 'siteLogout',
      accepted: true,
      ok: cleared.ok === true,
      name: cleared.name ?? name,
      cleared: cleared.cleared === true,
      scope: cleared.scope ?? '',
    }
  }

  /**
   * 接住抽屉里**点站点行**的意图：`{ cmd:'openSite', args:{ name } }`（0.8.1）。
   *
   * 客户端不再自己建页、也不再自己猜账户：这里按站点名取出 url，然后调
   * `tools.js` 的 `openPageWithSession`——**与 `page_open` 完全同一个函数**，
   * 所以"打开 → 记访问 → 会话快照恢复 → 恢复不了就自动登录"这条路径只有一份。
   *
   * 立刻回应（打开 + 会话恢复最长两分多钟，塞不进客户端 5 秒的回包），
   * 结果用 `notice` 送回界面；成功时再推一次 `library`（顺手刷新站点 / 历史）。
   */
  async function acceptOpenSiteIntent(input, args) {
    const id = typeof input?.id === 'string' ? input.id : ''
    const name = String(args?.name ?? args?.site ?? '').trim()
    if (!name) {
      await pushNotice(hub, '打开站点缺少站点名（意图需要 args.name）', 'error')
      return { recorded: true, id, intent: 'openSite', accepted: false, reason: '缺少 name' }
    }
    const found = await readSiteForLogin(name)
    const url = String(found.site?.url ?? '').trim()
    if (url === '') {
      await pushNotice(hub, `打开「${name}」没成功：${found.reason || '站点里没有它的地址'}`, 'error')
      return { recorded: true, id, intent: 'openSite', accepted: false, reason: '站点里没有地址' }
    }
    // 新开一页：抽屉里点站点行**不该把当前页顶掉**（与 0.8.0 之前的行为一致）
    void (async function () {
      try {
        const opened = await openPageWithSession({ ctx, hub, cmd: 'open', args: { url, newTab: true } })
        await pushLibraryQuietly(ctx, hub)
        if (opened.failed === true) {
          await pushNotice(hub, `打开「${name}」没成功：${opened.summary}`, 'error')
          return
        }
        const landed = String(opened.value?.url ?? url)
        const resume = opened.resume
        const tail = resume !== null && resume?.attempted === true ? `｜${String(resume.summary ?? '')}` : ''
        await pushNotice(hub, `已打开 ${landed}${tail}`, 'info')
      } catch (error) {
        await pushNotice(hub, `打开「${name}」异常：${error?.message ?? error}`, 'error')
      }
    })()
    return { recorded: true, id, intent: 'openSite', accepted: true, name, url }
  }

  /**
   * 0.16.1：客户端刷新 / 重启后把**上次开着的页签**交回来（`intent.restoreTabs`，args.tabs = [{url, active}]）。
   *
   * 为什么不留给客户端自己 `createTab(url)`：那样是本地直接 `loadURL`，**在 cookie 写回之前**
   * 就发出了请求 → 站点看见的是没有登录态的请求，于是落在登录页（真机：重启只剩最近一页，且 GitHub 掉登录）。
   * 这里每一页都走 `openPageWithSession`（导航前 `restoreCookiesBeforeNavigate`），与 `page_open` / 点站点行同一条路。
   *
   * 立刻回应，真正的恢复在后台顺序做；每页最长 45 秒，最多 12 页。
   */
  async function acceptRestoreTabsIntent(input, args) {
    const id = typeof input?.id === 'string' ? input.id : ''
    const raw = Array.isArray(args?.tabs) ? args.tabs : []
    const tabs = []
    const seen = new Set()
    for (const item of raw) {
      const url = String(typeof item === 'string' ? item : (item?.url ?? '')).trim()
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue
      seen.add(url)
      tabs.push({ url, site: String(item?.site ?? ''), active: item?.active === true })
      if (tabs.length >= 12) break
    }
    if (tabs.length === 0) return { recorded: true, id, intent: 'restoreTabs', accepted: false, reason: '缺少要恢复的页签' }
    void (async function () {
      try {
        // cookie 写回要靠一个**活着的** webview 目标走 CDP：一页都没有时先建一张空白页当锚点
        const probe = await runPageCommand(hub, 'tabs', {}, 5_000)
        let existing = Array.isArray(probe.value?.tabs) ? probe.value.tabs.length : 0
        const hadTabs = existing > 0
        if (existing === 0) {
          await runPageCommand(hub, 'tab_new', { url: '' }, 15_000)
        }
        let opened = 0
        for (let i = 0; i < tabs.length; i++) {
          // 第一页且原本没有页签：复用那张空白页（newTab:false），其余新开
          const newTab = hadTabs || i > 0
          const result = await openPageWithSession({ ctx, hub, cmd: 'open', args: { url: tabs[i].url, newTab }, waitMs: 45_000 })
          if (result.failed !== true) opened += 1
        }
        // 恢复上次激活的那一页
        const activeIndex = tabs.findIndex(function (item) { return item.active === true })
        if (activeIndex >= 0) {
          const list = await runPageCommand(hub, 'tabs', {}, 5_000)
          const want = Array.isArray(list.value?.tabs) ? list.value.tabs[activeIndex] : null
          if (want && want.id) await runPageCommand(hub, 'tab_switch', { id: want.id }, 5_000)
        }
        await pushLibraryQuietly(ctx, hub)
        ctx.logger?.info?.(`webview: 恢复上次的页签 ${opened}/${tabs.length} 页`)
      } catch (error) {
        await pushNotice(hub, `恢复上次页签异常：${error?.message ?? error}`, 'error')
      }
    })()
    return { recorded: true, id, intent: 'restoreTabs', accepted: true, count: tabs.length }
  }

  return {
    /**
     * 客户端持有一个长轮询（宿主挂住、命令一到立刻返回）。
     * **超时回 null 是正常状态**，不是错误。
     */
    poll: guard('poll', async (waitMs) => hub.pollWait(waitMs)),

    /** 客户端交结果（或意图）。参数过一个对象（字段名与描述符里的 wire 名一致）。 */
    report: guard('report', async (input) => {
      const intent = normalizeIntent(input?.value)
      if (intent === null) {
        const recorded = hub.report(input ?? {})
        // 客户端刚挂上（刷新 / 热重载）：把三份数据 + 外壳 CSS 再推一次。
        // 之前只有 `apply` 时推那一次——客户端那次没领到（晚于首次 poll 才挂上、或壳重建过），
        // 抽屉就永远显示「还没有站点（宿主未提供）」、样式表也永远不在页面上。
        // **不 await**：客户端 report 只等 5 秒，而这里要读两个文件；推不动记一笔就算了（列表是界面的事）。
        if (isClientBootReport(input?.value)) {
          void pushLibraryQuietly(ctx, hub).then(function (pushed) {
            if (pushed.pushed !== true) ctx.logger?.warn?.(`webview: 客户端就绪后重推 library 没成功（${pushed.error ?? '未知原因'}）`)
          }).catch(function (error) {
            ctx.logger?.warn?.(`webview: 客户端就绪后重推 library 抛了（${error?.message ?? error}）`)
          })
        }
        return recorded
      }
      if (intent.cmd === 'login') return acceptLoginIntent(input ?? {}, intent.args.site)
      if (intent.cmd === 'favorite') return acceptFavoriteIntent(input ?? {}, intent.args.url)
      // 0.6.0：抽屉里拖动排序 / 点 × 删除
      if (intent.cmd === 'sitemove' || intent.cmd === 'site_move') return acceptSiteMoveIntent(input ?? {}, intent.args)
      if (intent.cmd === 'siteremove' || intent.cmd === 'site_remove') return acceptSiteRemoveIntent(input ?? {}, intent.args)
      // 0.7.0：内联添加表单 / 右键菜单「解除登录」
      if (intent.cmd === 'siteadd' || intent.cmd === 'site_add') return acceptSiteAddIntent(input ?? {}, intent.args)
      if (intent.cmd === 'sitelogout' || intent.cmd === 'site_logout') return acceptSiteLogoutIntent(input ?? {}, intent.args)
      // 0.8.1：抽屉里点站点行 → 走 `page_open` 同一份实现（打开 + 会话恢复 + 不行就自动登录）
      if (intent.cmd === 'opensite' || intent.cmd === 'open_site') return acceptOpenSiteIntent(input ?? {}, intent.args)
      if (intent.cmd === 'restoretabs' || intent.cmd === 'restore_tabs') return acceptRestoreTabsIntent(input ?? {}, intent.args)
      // 0.15.0：CDP 载体（外部浏览器）已退役——`cdpInput` / `cdpMode` 两条意图连带被删，
      // 客户端那边也早就不发了。真收到（旧客户端）就按"不认识的意图"如实回一句。
      // 认不出的意图：**说清楚**，别静默丢掉（客户端会把它显示在抽屉底部那行）
      await pushNotice(hub, `不认识的意图：${intent.cmd}`, 'error')
      return { recorded: true, id: typeof input?.id === 'string' ? input.id : '', intent: intent.cmd, accepted: false, reason: '未知意图' }
    }),
  }
}

/**
 * 注册面板：先声明接口，再把实现挂上去。
 *
 * 用 `ctx.inject(['typert'], ...)` 而不是写进插件级 `inject`：`typert` 只在有 Web 界面的
 * profile 里存在，而工具本身不依赖界面——没有它就不注册远程服务，其余照常。
 */
export function registerPanel(ctx, { hub }) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'webview: typert invocations')
    scope.reflect.provide(PANEL_NAMESPACE, bindPanelService(createPanelService({ hub, ctx })))
    ctx.logger?.info?.('webview: 探针远程服务已挂载（remote.webviewProbe）')
  })
}
