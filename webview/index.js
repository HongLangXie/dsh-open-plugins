/**
 * dsh-plugin-webview — 宿主半边入口。
 *
 * 本插件是一个**内嵌浏览器外壳**：客户端半边造一个租约 `<webview>` 把网页显示出来，
 * 宿主把这套"打开 / 读文 / 快照 / 点击 / 输入 / 按键 / 求值 / 状态"做成 agent 工具，
 * 人和模型操作的是**同一个页面**——所以人在里面点验证码、模型在里面点链接，都算数。
 *
 * 分工：
 *   - `src/probe.js`    两半之间的状态机（命令队列 + 长轮询 + 结果等待 + 排障快照）
 *   - `src/panel.js`    typert 远程服务 `webviewProbe`（`poll` / `report`；0.5.0 起还认
 *                       `report` 里的 `intent`——客户端点「登录」的反向请求走这条路）
 *   - `src/runner.js`   入队 → 等结果 → 翻译成结论（超时要分清卡在哪一环）
 *   - `src/commands.js` 最初那批 `page_*` 的唯一一张命令表（校验 / 命令名 / 念结果）
 *   - 0.4.0 起多页与站点也在这张表里：`tabs` / `tab_new` / `tab_close` / `tab_switch`
 *     由 `page_tabs` 按 action 分发（`tool: null`，不单独注册）；`sites` 是**纯宿主命令**
 *     （`src/sites.js` 读 webvault 的设置文件，不下发客户端）
 *   - `src/library.js` 0.5.0：历史 / 收藏的账本 `<DSH_HOME>/webview/library.json`
 *     （`page_history` / `page_favorite` / `page_library` 都是纯宿主命令），
 *     以及**主动下发**给客户端的 `library` 命令（三份数据一次给齐）
 *   - `src/store.js`   0.6.0：library.json 的**唯一**读写入口（原子写 + 串行队列）。
 *     站点段与历史 / 收藏改的是同一份文件，IO 分开必然互相抹掉，所以提到这里
 *   - `src/sites-store.js` 0.6.0：站点段（可人工增删 / 拖动排序；首次从 webvault 播种一次；
 *     密码先读 `webview/<name>` 再回退 `webvault/<name>`；每次改动自增 `sitesVersion`）
 *     0.7.0 起**内置站点 `deepseek` 永远在第 0 位**（删不掉、挪不走，其余站点从 1 编号）
 *   - `src/site-tools.js`  0.6.0：`page_site_edit` / `page_site_password` 两条工具
 *   - `src/site-logout.js` 0.7.0：`page_site_logout`（解除登录：只删本插件存的 `webview/<name>`，
 *     webvault 那条只提示不动；**网站自身的 cookie 由宿主管理，插件清不了**，重启后才真正要求重新登录）
 *   - `src/login.js`   0.5.0：一键登录 `page_login`（webvault 站点 + 凭据服务密码 +
 *     现有命令通道编排，60 秒有界）；客户端点「登录」也复用同一个 `loginFlow`
 *     （0.6.0 起站点改按本插件账本的 sites 段找，工具表拆到 `src/login-tool.js`）
 *   - `src/tools.js`    把各张命令表合并并注册成 agent 工具（打开成功顺手记一条历史）
 *   - `src/client-styles.js` 0.7.1：外壳的全部样式（**逐字**从 `client.js` 搬过来的），
 *     搭 `library` 命令的 `args.css` 下发；客户端收到后写进 `#dsh-webview-style`
 *   - 0.8.0 会话快照（宿主给的分区是内存会话，cookie 不落盘，所以**用页面脚本自己存**）：
 *     `src/session-snapshot.js`（页面脚本抓 / 写 `document.cookie` 与 `localStorage`，两侧都有界）、
 *     `src/session-store.js`（`<DSH_HOME>/webview/sessions.json`，原子写 + 坏文件留 `.bak`）、
 *     `src/session-tools.js`（`page_session_save` / `page_session_forget` / `page_session_list`）、
 *     `src/session-resume.js`（打开已知站点 → 有快照先恢复 → 仍是登录页再补账号密码登录，
 *     结论只认"页面上还有没有可见密码框"）、`src/login-gate.js`（三处登录入口共用一把闸，不并行提交）
 *   - 0.9.0 自动登录看门狗：`src/login-watchdog.js`（定时看当前活动页，发现已知站点的登录页就
 *     自己登录——**复用** `loginFlow` 与 `login-gate`，四条上限叠加；每次 tick 的结论落在
 *     `<DSH_HOME>/webview/watchdog.json`）+ `src/settings.js`（设置项 `autoLoginWatchdog`，
 *     默认开；`<DSH_HOME>/webview/settings.json` 优先、profile config 兜底）
 *   - `client.js`       客户端半边：外壳 UI + 执行命令 + 回传（页面落到某地址时按 host 自动登录，见 `autoLoginFor`）
 *   - 0.10.0 CDP 载体（`src/cdp-browser.js` + `src/cdp-tools.js`）：用**真 Chrome + 持久 profile**
 *     （`<DSH_HOME>/webview/chrome-profile`）驱动一个真浏览器，把画面串流回面板、把输入转发回去。
 *     为什么：`<webview>` 的分区只能是租约给的内存会话（加 `persist:` 会被 `will-attach-webview` 拦），
 *     **重启必掉登录态**；Chrome 用 `--user-data-dir` + `--remote-debugging-port` 让 cookie 自己落盘
 *     （必须走 CDP `Browser.close` 关，`taskkill /F` 会丢——实测过），于是登录态重启不掉。
 *     十个工具 `page_cdp_open/view/text/click/type/key/wheel/state/cookies/close` 在宿主直接跑
 *     （不经过客户端）；客户端只把帧画成 `<img>`、把点按回传成 `cdpInput` 意图。
 *     帧的下发走 `{cmd:'cdpFrame'}`，**base64 只给客户端**，模型侧只看到序号与尺寸。
 *   - 0.12.0 会话**自动保存**：`src/session-autosave.js`（定时看当前活动页——没有可见密码框 +
 *     `localStorage.userToken` 非空 + host 对得上站点段 → 抓一份存进 `sessions.json`，每站 5 分钟最多一次；
 *     设置项 `autoSaveSession`，默认开）。为什么：扫码 / 人工登录这条路径上**没人调 `page_session_save`**，
 *     所以 0.11.0 及以前 `sessions.json` 里永远只有"账号密码登录成功"的那几个站，
 *     扫码登录的会话从来没被存过。恢复那一侧本来就是完整的（`session-resume.js` 写回 + 整页刷新）。
 *   - 0.12.2 补上"写回"的另一侧：`src/session-restore-watch.js`。自动保存那一轮判定"当前页未登录"后，
 *     若磁盘上该站的快照自己像登录态（`loginEvidence`，只有 `userToken` 仍不算），就调
 *     `restoreSession()` 写回一次（cookie + storage + 整页刷新），**每站每进程最多 1 次**；
 *     刷新后再判一次，仍是未登录只记 `restore-ineffective`，不反复刷页面。
 *     为什么需要：重启后那一页是**客户端自己**恢复的，绕过了 `page_open` 那条宿主恢复路径。
 *   - 0.13.0 CDP 载体换底座 + 多标签（新文件 `src/cdp-tabs.js`）：
 *     ① **默认 Microsoft Edge**（Windows 自带，不用另外装），找不到才回落 Chrome，回落原因进
 *        `page_cdp_state` 的 `browser.fallback`；profile 按浏览器分开
 *        （`<DSH_HOME>/webview/edge-profile` / `chrome-profile`，**绝不碰使用者日常在用的配置**）；
 *     ② Edge 启动参数带 `--no-first-run --no-default-browser-check --disable-sync
 *        --disable-background-networking` + 关微软账户特性（`EDGE_ACCOUNT_FEATURES`），
 *        不让它弹登录 / 同步 / 首启引导（实测口径见 `cdp-tabs.js` 文件头）；
 *     ③ 多标签走 CDP **Target 域**（浏览器级一条连接 + 每标签一条 page 级连接）：
 *        `page_cdp_tabs`（list / new / close / activate）是标签入口，其余 `page_cdp_*` 多了可选
 *        `tab`，`page_cdp_open` 多了 `newTab`；`page_cdp_state` 的 details 带 `tabs[]` 与 `browser`；
 *     ④ **串流只跟激活标签**（切标签先停旧的、再起新的），设置项 `cdpBrowser` 默认 `edge`。
 *   - 0.12.3 针对同一次真机实测返工两处：① `restoreSession` 写回后改成导航到**站点根**
 *     （`origin + '/'`）——在 `/sign_in` 上刷新等于再让登录页把刚写回的 token 清一次；
 *     ② 写回且稳 8 秒判成功后**立刻重存一份快照**（`session-restore-watch.js` 的 `resaveNow`），
 *     这是唯一允许绕过每站 5 分钟冷却的时机（只这一次，之后仍按冷却，且这次也记进 `perSite`）。
 *   - 0.14.0 密码本式自动填充：`src/autofill.js`（宿主编排）+ `src/autofill-script.js`（页面脚本）。
 *     登录页出现后：① 在账号 / 密码框下方弹「已保存的账户」面板，点一下把账号与密码一起填进去
 *     （Shadow DOM，深浅色两套配色；同一页面只挂一次，`window.__dshAutofill` 是标记）；
 *     ② 按**站点级** `autofill` 档位自动处理：`off` 完全不碰 / `fill` 填好不提交（默认）/
 *     `submit` 填完再点登录（沿用 `loginFlow` + `login-gate`）。
 *     触发点只有两处：`tools.js` 的 `openPageWithSession` 与 `login-watchdog.js` 的 tick（都只调用）。
 *     每导航最多注入 3 次（间隔 1.5 秒）、30 秒内失败不重试、`submit` 每站 5 分钟冷却；密码只进输入框。
 *   - `client.js` 仍然一行没动：注入走的是**已有的** `eval` 命令通道。
 *   - 0.16.0 登录方式兼容（`login-probe.js` / `login-steps.js` / `totp.js` / `login.js`）：
 *     `page_login` 从"单步表单"升级成**按页面形态走多步**的状态机——标准表单 / 两步登录（账号 →
 *     「下一步」→ 密码）/ 图形验证码（账号密码先填好、不提交，留给人过）/ 二次验证（身份验证器 TOTP
 *     用 `page_site_totp` 存的密钥自动算码）/ 扫码（不代扫，`needsHuman:"qr"`）。
 *     `page_snapshot` / `click` / `type` 跨同源 iframe；自动填充与看门狗改为"等表单出现再判定"；
 *     看门狗常驻（去掉 30 分钟值守窗口与每进程 3 次上限，改按站点冷却 + 失败退避），
 *     单例放 `globalThis` 防 HMR 重载后双实例写坏 `watchdog.json`。
 *   - 0.16.1 重启保活修复（`cookie-vault-jar.js` / `cookie-vault-sync.js` / `cookie-vault-nav.js`）：
 *     cookie 仓库改成一份整罐（写回按 cookie 自己的 domain 匹配、导出增量合并保留未访问域名与登录页旧值、
 *     后台写回只补缺失不覆盖新 cookie）；客户端把上次开着的页签记进 `dsh-webview-tabs`，重启后经
 *     `restoreTabs` 意图逐页走 `openPageWithSession`；非 Electron 客户端（split-workspace WebView2 窗口）
 *     不再领取命令；`domainMatches` 按 host-only 语义匹配。
 *
 * 零依赖、免构建：源码即产物（插件规范 第一节）。
 */
// 0.15.0（2026-11-19）：外部浏览器载体**退役**。`page_cdp_*` 与 `src/cdp-*.js` 不再注册/加载——
// 面板改用「DSH 自己的调试口 + cookie 仓库（src/cookie-vault.js）」做持久登录，不需要任何外部进程。
// 那几个文件暂时留在目录里（同一个提交里没删是为了让这轮改动可回滚），下一次清理再删。
import { installAutofill } from './src/autofill.js'
import { exportOnDispose, installCookieVault, stopCookieVault } from './src/cookie-vault.js'
import { COOKIE_VAULT_TOOL } from './src/cookie-vault-tool.js'
import { healNoDebugPort } from './src/cookie-vault-selfheal.js'
import { installCredentialPrompt } from './src/credential-prompt.js'
import { pushLibrary } from './src/library.js'
import { resolveDshHome } from './src/home.js'
import { startLoginWatchdog, stopLoginWatchdog } from './src/login-watchdog.js'
import { createProbeHub } from './src/probe.js'
import { registerPanel } from './src/panel.js'
import { startSessionAutosave, stopSessionAutosave } from './src/session-autosave.js'
import { resetRestoreWatch } from './src/session-restore-watch.js'
import { readSettings } from './src/settings.js'
import { registerTools } from './src/tools.js'

export const name = 'webview'

/**
 * 只硬依赖 `tools`（要注册 agent 工具）。
 * `typert` **故意不写在这里**：它只在有 Web 界面的 profile 里存在，
 * 写进 inject 会变成"没有它整个插件就不工作"——那是错的语义（插件规范 第五节第 2 条）。
 * 面板自己在 `registerPanel` 里用 `ctx.inject(['typert'], …)` 处理。
 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const hub = createProbeHub()
  registerTools(ctx, { hub })
  // 0.15.5：cookie 仓库的自检工具（"这次启动没带调试口"这种问题得能查、能给修法）
  ctx.tools.register(COOKIE_VAULT_TOOL)
  // 外部浏览器那条已退役（见文件头 0.15.0 说明）：不再注册 `page_cdp_*`。
  registerPanel(ctx, { hub })

  // 0.14.0：密码本式自动填充。`installAutofill` 只做两件事——登记 `ctx` / `hub`、把清理挂到
  // `ctx.effect`（卸载 / 禁用时把失败缓存与提交冷却清掉，否则 `set_bundle` off → on 之后
  // 那个站看起来"再也不填了"，与 0.12.2 的写回记账同一个教训）。
  // **注入不在这里触发**：`tools.js` 的 `openPageWithSession`（open / tab_new / 抽屉点站点）
  // 与 `login-watchdog.js` 的 tick（当前页变成登录页）各调一次 `maybeAutofill`。
  installAutofill(ctx, hub)

  // 0.14.1：「登录成功后问一句"是否保存这个站的账号密码"」。与自动填充同一个形状——
  // `installCredentialPrompt` 只登记 `ctx` / `hub`、把清理挂到 `ctx.effect`（卸载 / 禁用时
  // 内存里记的输入值、问过 / 拒绝过的站点集合一起丢掉，否则 `set_bundle` off → on 之后
  // 那个站看起来"再也不问了"）。
  // **触发也不在这里**：`login-watchdog.js` 的 `runTick()` 每拍调一次 `maybePromptCredentialSave`
  // （它在登录页上记值、在"登录页消失"那一拍问一句、下一拍回收答案）。
  installCredentialPrompt(ctx, hub)

  // 0.10.0 的 CDP 帧泵与"退出时优雅关闭我们的 Chrome"都已随外部载体一起退役（2026-11-19）：
  // 面板改用「DSH 自己的调试口 + cookie 仓库」做持久登录，不再有任何后台浏览器进程需要照看。
  // 帧泵尤其**不能再挂**——客户端已删掉 `cdpFrame` 分支，推过去只会把状态行刷成
  // 「命令缺少 script（宿主与客户端版本不匹配）：cdpFrame」。

  // 启动后**尽早**把三份数据（站点 / 收藏 / 历史）推进队列：客户端第一次 poll 就能领走。
  // 这里必然是异步的（要读两个文件），所以是"入队越早越好"而不是"绝对先于第一次 poll"：
  // 真赶上客户端抢在前面，这条命令就落在它下一次 poll 上——同样是立刻可见，不会丢。
  // 推不动只记一笔，绝不影响插件启动（列表是界面的事）。
  void pushLibrary(ctx, hub).then(function (pushed) {
    if (pushed.pushed !== true) {
      ctx.logger?.warn?.(`webview: 启动推送 library 没成功（${pushed.error ?? '未知原因'}），客户端列表要等下一次数据变更才刷新`)
    }
  })

  // 0.9.0：自动登录看门狗。`ctx.effect` 包住 = 插件卸载 / 禁用时定时器跟着清掉（可逆）；
  // 读设置是异步的（要读 `<DSH_HOME>/webview/settings.json`），所以先把"可撤销"这一步占住：
  // 设置还没读完插件就被卸载的话，`cancelled` 让这一次什么都不做——**不会留下孤儿定时器**。
  ctx.effect(() => {
    let cancelled = false
    const dshHome = resolveDshHome()
    void readSettings(dshHome, config)
      .then(function (read) {
        if (cancelled) return
        if (read.reason) ctx.logger?.warn?.(`webview: 读设置有问题（${read.reason}）`)
        if (read.settings.autoLoginWatchdog !== true) {
          ctx.logger?.info?.('webview: 自动登录看门狗已关（autoLoginWatchdog === false）：后台不会自己填账号密码')
          return
        }
        const started = startLoginWatchdog({ ctx, hub, dshHome })
        if (started.started !== true) {
          ctx.logger?.info?.('webview: 自动登录看门狗已经在跑（一个进程只许一份），这次不再拉起')
        }
      })
      .catch(function (error) {
        ctx.logger?.warn?.(`webview: 自动登录看门狗没起来（${error?.message ?? error}）`)
      })
    return () => {
      cancelled = true
      stopLoginWatchdog('插件卸载 / 禁用')
    }
  }, 'webview: 自动登录看门狗')

  // 0.12.0：会话**自动保存**。扫码 / 人工登录这条路径上没有人调 `page_session_save`，
  // 所以 `sessions.json` 里永远只有"账号密码登录成功"的那几个站。这里补上"存"这一侧：
  // 定时看当前活动页，没有可见密码框 + `localStorage.userToken` 非空 + host 对得上站点段，
  // 就抓一份存下来（抓 / 存都复用 `session-snapshot` / `session-store`，每站 5 分钟最多一次）。
  // 写法与看门狗同一套：`ctx.effect` 包住 = 卸载 / 禁用时定时器跟着清掉（可逆）；
  // 设置是异步读的，所以先把"可撤销"占住——读设置期间被卸载的话 `cancelled` 让这一次什么都不做。
  ctx.effect(() => {
    let cancelled = false
    const dshHome = resolveDshHome()
    void readSettings(dshHome, config)
      .then(function (read) {
        if (cancelled) return
        if (read.reason) ctx.logger?.warn?.(`webview: 读设置有问题（${read.reason}）`)
        if (read.settings.autoSaveSession !== true) {
          ctx.logger?.info?.('webview: 会话自动保存已关（autoSaveSession === false）：登录态只会在 page_login / 会话恢复时存')
          return
        }
        const started = startSessionAutosave({ ctx, hub, dshHome })
        if (started.started !== true) {
          ctx.logger?.info?.('webview: 会话自动保存已经在跑（一个进程只许一份），这次不再拉起')
        }
      })
      .catch(function (error) {
        ctx.logger?.warn?.(`webview: 会话自动保存没起来（${error?.message ?? error}）`)
      })
    return () => {
      cancelled = true
      stopSessionAutosave('插件卸载 / 禁用')
    }
  }, 'webview: 会话自动保存')

  // 0.12.2：会话**写回**。真正的调用在自动保存那一轮里（判定"当前页未登录"之后 →
  // `session-restore-watch.js` 的 `tryRestoreSnapshot`，写回本身复用 `session-snapshot.js`）。
  // 这里只占"可撤销"这一步：卸载 / 禁用时清掉"本进程已写回过哪些站"的记账——
  // 不清的话，关掉再开（`set_bundle` off → on）那一站就再也不写回了，看起来像功能坏了。
  ctx.effect(function () {
    return function () { resetRestoreWatch() }
  }, 'webview: 会话写回记账')

  // 0.15.0：cookie 仓库。0.8.0 的会话快照靠页面脚本抓 `document.cookie`，而 **httpOnly 的 cookie
  // 页面永远读不到**（OA 的 `JSESSIONID` 就是 httpOnly）——这类站"存了快照也恢复不回来"。
  // 这里改走 DSH 自己的调试口（`--remote-debugging-port`）：`Network.getAllCookies` 读全部（含
  // httpOnly）、`Network.setCookie` 写回，于是登录态在"面板内"达到浏览器级持久。
  // 时机全在 `cookie-vault.js`：每 60 秒导出一次（`ctx.effect` 可逆，客户端没打开时跳过）、
  // 启动 20 秒后写回一次（仍是登录页就再导出一次）、导航后由 `tools.js` 顺手调一次、卸载时尽力导出。
  // 设置项 `cookieVault` 默认开；关掉只影响这条后台行为。
  ctx.effect(() => {
    let cancelled = false
    const dshHome = resolveDshHome()
    void installCookieVault({ ctx, hub, config, dshHome })
      .then(function (installed) {
        if (cancelled) {
          // 读设置期间插件就被卸载 / 禁用了：把刚挂上的定时器立刻收掉，**不留孤儿**
          stopCookieVault('安装过程中被卸载')
          return
        }
        if (installed.enabled !== true) return
        ctx.logger?.info?.(`webview: cookie 仓库已就绪（${installed.reason}）`)
        // 0.15.7：**这次启动没带调试口**是唯一"静默失效"的形态（手动双击图标启动就是这样），
        // 所以除了工具里能查，这里也主动做两件事：挪走过期端口文件（它会一直误导下次启动）、
        // 往状态行推一条"怎么修"。每进程只做一次。
        if (installed.port === null) {
          void healNoDebugPort({ hub, dshHome, reason: installed.reason, logger: ctx.logger })
            .then(function (healed) {
              if (healed.quarantined?.moved === true) {
                ctx.logger?.warn?.(`webview: 已把过期端口文件挪到 ${healed.quarantined.to}`)
              }
            })
            .catch(function () { /* 自愈失败不影响别的 */ })
        }
      })
      .catch(function (error) {
        ctx.logger?.warn?.(`webview: cookie 仓库没起来（${error?.message ?? error}）`)
      })
    // 卸载 / 禁用：**尽力**导出一次再复位；`exportOnDispose` 立刻返回，绝不拖住宿主卸载
    return () => {
      cancelled = true
      exportOnDispose({ dshHome, logger: ctx.logger })()
    }
  }, 'webview: cookie 仓库')

  ctx.logger?.info?.('webview: 外壳已注册（page_open / page_text / page_snapshot / page_click / page_type / page_press / page_eval / page_state / page_show / page_hide / page_tabs / page_sites / page_site_edit / page_site_password / page_site_totp / page_site_logout / page_history / page_favorite / page_library / page_login / page_session_save / page_session_forget / page_session_list；外部浏览器载体已退役，page_cdp_* 不再注册；远程服务 remote.webviewProbe）')
}
