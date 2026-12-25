# webview（`dsh-plugin-webview`）

把浏览器**嵌进 DSH 对话上方的「网站」页签**，并让 agent 能读这个页面、点这个页面的插件。
用户在同一个视图里可以直接操作（过验证码、扫码确认），agent 用 `page_*` 工具在同一页上干活。

> **使用前先读 [`RULES.md`](RULES.md)**：下载按主题归档到本地资料目录；操作网页按内嵌浏览器规则；不新增使用/下载流水账，规则未覆盖按同类做法类推。

> 本文件是该插件目录的**索引**：只记录本目录有什么、怎么用、怎么装，

## 现在到哪一步

| 版本 | 形态 | 能干什么 |
| :--- | :--- | :--- |
| **0.1.4** | 探针：一条闭环，跑通即止 | 工具 `webview_probe`：拿租约 → 造 `<webview>` → 加载 → `executeJavaScript` 读回 `title` / `bodyLength` / `href`。实测 `title="Example Domain"`、`bodyLength=917`，租约可复用（第二次探测沿用同一个 webview，约 9 秒） |
| **0.2.0** | 外壳 | 内嵌浏览器视图（地址栏 / 后退前进刷新 / 当前标题 / 状态行；侧栏槽位试注入，失败退化可拖动可放大的浮动面板）+ 8 个 `page_*` 工具：`page_open`（45 秒）/ `page_text` / `page_snapshot` / `page_click` / `page_type` / `page_press` / `page_eval` / `page_state`（其余 30 秒）。命令协议与 `value` 形状见下节 |
| **0.2.1** | 外壳默认隐藏 | "不要浮动面板 / 新增标签页也不好" → 外壳仍挂在 DOM 里、保持真实尺寸，但整个盒子放在视口外（`left:-4000px`）+ 不拦指针，界面上不占任何位置，也不再注册侧栏标签页；**只有 `page_show` 才挪回右侧大窗**（无全屏遮罩、工具条 ✕ 收回），`page_hide` 收回。隐藏只是看不见：webview 仍在 DOM 里且已附着，`loadURL` / `executeJavaScript` 照常跑。新增 `page_show`（可选 `url`，45 秒）/ `page_hide`（30 秒），共 10 个工具 |
| **0.3.0**（当前） | **对话上方的「网站」页签** | "不要浮动面板，这影响我看界面""做成在对话页面上面添加" → 注册 `conversation.view`（`id: webview`，`order: 30`，label `网站`），页签里**就是网页本身 + 一条极简工具条**（地址框 / 刷新 / ✕），不再自带浏览器 UI、不再有浮动盒子。**webview 不进 React 树**：宿主是 `renderSlot('conversation.view', …, { only: viewId })`，切页签会卸载组件；所以 webview 住在 body 的常驻容器 `#dsh-wv-keep`，页签组件只渲染**占位块**（量矩形），激活时把容器 `fixed` 对位到该矩形、切走时挪出视口（`left:-20000px`）——**全程不 reparent**，切回「对话」/「Git」/「网站」页面都还在。同时修掉 guest 视口卡 150px 的老缺陷（见下节） |
| **0.4.0**（当前） | **多页 + 站点列表** | "界面布局做得现代化一些，以后可能有多个页面什么的" → 页签内改成**多页**：每页一个独立 `<webview>` + 独立租约，标签条可新建/切换/关闭（`page_tabs` 的 `list`/`new`/`close`/`switch`），切页只换显示、**不 reparent 不重载**；左侧站点抽屉 + 空状态卡片网格，数据来自 `page_sites`（宿主读 `webvault` 设置，**只读、不碰密码**）。`page_open` 新增 `newTab`。共 12 个工具 |
| **0.16.0**（当前） | **登录方式兼容** | `page_login` 从单步表单升级为**按页面形态走多步**：标准表单 / 两步登录（账号 →「下一步」→ 密码）/ 图形验证码（账号密码先填好、不提交，留给人过）/ 二次验证（身份验证器 TOTP，用新工具 `page_site_totp` 存的密钥自动算码）/ 扫码（不代扫，`needsHuman:"qr"`）。`page_snapshot`/`click`/`type` 跨同源 iframe；自动填充与看门狗等表单出现再判定；看门狗**常驻**（不再 30 分钟收工）。 |
| **0.16.1**（当前） | **重启保活修复** | cookie 仓库改成一份整罐（按 cookie 自己的 domain 写回、导出增量合并保留未访问域名与登录页旧值、后台写回只补缺失不覆盖新 cookie、登录成功后立刻导出）；客户端持久化并恢复上次全部页签（经宿主 `openPageWithSession`、导航前写回）；非 Electron 客户端不再抢命令；`domainMatches` 按 host-only 语义匹配 |
| **0.16.2**（当前） | **界面复位** | 网站面板以磁盘的 `client.js` / `src/client-styles.js` 为准：抽屉是文本行（站点名 / 地址 / 右键菜单），工具条恢复 `← → ⟳ 地址栏 ⤢ ✕`；挂载时清掉旧实例残留的同 id 保活层，避免旧 DOM 盖住新层 |
| **0.16.3**（当前） | **样式隔离** | 根因是其他插件把未加作用域的通用类名规则（`.n` 44px 圆等）注入同一文档、撞上外壳的 `.n/.u/.h/.c`；外壳样式第一条加 `#dsh-wv *{all:revert}` 复位，自己的 `#dsh-wv …` 规则再逐条生效 |


## 两个必须记住的坑（0.3.0 实测，别再踩）

1. **切页签 = 卸载组件。** 宿主渲染页签用的是 `renderSlot('conversation.view', …, { only: viewId })`，
   非当前页签的组件**根本不渲染**。所以 webview 不能挂在页签组件里，只能住在 body 的常驻容器
   `#dsh-wv-keep`，页签组件只负责"量矩形 + 报激活/卸载"。也不要在切页签时把 webview 挪进别的父节点：
   租约是一次性的，`<webview>` 一旦脱离文档就可能重载，页面状态就丢。
2. **guest 视口卡 150px 的真相不是布局。** `<webview>` 内部那个 `<iframe>` 才是 guest 的画布，它只带
   `flex:1 1 auto; width:100%`、**没有 height**：元素若是 `display:block`，这个 iframe 就是 `inline` 且没有
   高度 → 落回 iframe 的默认高度 **150px**。症状极具迷惑性：元素 rect 一切正常（1082×743），但页面里
   `window.innerHeight` 恒为 150、`innerWidth` 却精确跟随。**修法就是把 webview 元素设成 `display:flex`**
   （尺寸仍用内联 px 写；`inset:0` / 百分比高度那条链不可靠）。

## 命令协议（`cmd` + `args` 逐字如此）

宿主入队、客户端执行并回传 `{ id, ok, value, error }`：

| cmd | args | 客户端行为 | value |
| :--- | :--- | :--- | :--- |
| `open` | `{url}` | `loadURL` → 等 `did-finish-load`（失败等 `did-fail-load`） | `{url, title, ok}` |
| `text` | `{offset=0, limit=20000}` | `document.body.innerText` 切片 | `{text, offset, total, truncated}` |
| `snapshot` | `{}` | 扫 `a,button,input,textarea,select,[role=button],[onclick]`，写 `data-dsh-ref="eN"` | `{items:[{ref,tag,role,name,href,disabled}], count}` |
| `click` | `{ref}` 或 `{selector}` | 找元素 → 滚进视野 → `.click()` | `{ok, ref, matched}` |
| `type` | `{ref\|selector, text, submit=false}` | 聚焦 → 原生 setter 写值 → `input`/`change` → 可选回车 | `{ok, ref, matched}` |
| `press` | `{key}` | 焦点元素上 `keydown`/`keypress`/`keyup` | `{ok, key}` |
| `eval` | `{code}` | 原样 `executeJavaScript(code)` | `{value}` |
| `state` | `{debug=false}` | 读 `url` / `title` / `loading`；`panel` 给出页签区域与 webview 的实时几何（`tabActive` / `visible` / `pane`），`debug:true` 再带外层容器与元素内联尺寸 | `{url, title, loading, panel, debug}` |
| `show` | `{}` 或 `{url}` | 给了 `url` 先 `loadURL` 等加载完；再尽力切到「网站」页签（按可见文本点一下页签按钮，点不到就如实返回 `tabActive:false`）并显示 | `{ok, visible, tabActive, tabs, url, title}` |
| `hide` | `{}` | 把保活层挪出视口（页签内容区露出"网页已收起，点这里显示"），页面与租约照旧 | `{ok, visible:false, tabActive}` |

`click` / `type` 失败时 `ok:false` 并带一个 `reason` 字段（说清"页面上没有匹配的元素"）。
`click` / `type` 的 `ref` 与 `selector` **二选一**：都给或都不给，工具会当场报错，不会静默挑一个。

## 怎么用

```
page_open({ url: "https://example.com" })   // 打开 → 在对话上方的「网站」页签里看
page_text({})                               // agent 读正文
page_show({})                               // 要人过验证码 / 扫码时把人带到这个页签
```

- 命令入队后**最多等 30 秒**；客户端持有一个长轮询（宿主挂住 `poll`，命令一到立刻返回）。
- 失败时说清**卡在哪一环**（客户端没来轮询 / 命令没被领走 / 领走了但没回话 / 卡在 `loadURL` …），
  不返回"大概成功"的空壳。
- 页面上出现的东西由 `executeJavaScript` 读回，因此**这个页面里的 JS 是 agent 能在你登录着的页面上执行任意脚本**
  ——风险量级与 `browser_*` 扩展方案相同，展开在设计的第六节。

## 怎么装

装进本机 desktop profile（当前已经是这个状态）：

1. `plugin_manager` 的 `install_bundle` 指向本目录（profile 里落成 `link:` 依赖）；
2. `package.json` 里两处开关缺一不可：`dsh.bundle.patch`（宿主半边生效）、`dsh.client.platform: "web"`（才会加载 `client.js`）；
3. 装完**重启宿主**；只改 `client.js` 的话用 `plugin_manager` 重装一次本 bundle 即可（实测会重载客户端，
   不用重启宿主）。

换机/重装走同一条路；不要在 profile 里手改。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。`dsh.bundle.patch` 是它能不能生效的开关；`dsh.client.platform: "web"` 才会加载 `client.js` |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行） |
| `index.js` | 宿主半边入口（`name` / `inject` / `apply`） |
| `src/probe.js` | 两半之间的状态机：命令队列（含 `script` 信封）/ 结果等待 / 排障快照 |
| `src/panel.js` | typert 远程服务 `webviewProbe`（`poll` / `report`），带网关必需的 `typertRemote` 绑定 |
| `src/runner.js` | 入队 → 等结果 → 翻译成结论；超时按"没来轮询 / 没被领走 / 领走了没回话"三种归因 |
| `src/commands.js` | 10 个 `page_*` 的**唯一一张命令表**（参数校验 / 命令名 / 人话渲染） |
| `src/page-scripts.js` | 在 guest 页面里跑的五段脚本（`text`/`snapshot`/`click`/`type`/`press`），随命令下发；见下节"为什么在宿主侧" |
| `src/tools.js` | 把命令表注册成 agent 工具（表驱动，不逐个手写） |
| `src/login-probe.js` | 0.16.0：登录页形态探测（跨同源 iframe 的只读扫描）+ 分类 `form`/`captcha`/`otp`/`qr`/`username-only`/`none` + 失败措辞识别 |
| `src/login-steps.js` | 0.16.0：登录编排的动作件（等渲染 / 等形态 / 填一栏 / 按文字点按钮 / 勾「记住账号」/ 判成败 / 推 notice） |
| `src/login-site.js` | 0.16.0：读站点的登录信息（url / 账号 / webvault 的 `loginHints`）与密码入口 |
| `src/totp.js` | 0.16.0：RFC 6238 验证器码、`otpauth://` 解析、密钥读写宿主凭据服务（`webview-totp/<site>`，不回显） |
| `src/cookie-vault-jar.js` | 0.16.1：cookie 整罐的纯逻辑（`domainMatches` / `cookiesForHost` / `mergeExport` / `unifyVault`） |
| `src/cookie-vault-sync.js` | 0.16.1：cookie 仓库的导出 / 写回实现（从 `cookie-vault.js` 拆出；依赖由 `installSyncHooks` 注入） |
| `client.js` | 客户端半边：`conversation.view` 页签注册 + `#dsh-wv-keep` 保活层 + 极简工具条 + webview 生命周期 + 执行命令并回传（单文件，600 行） |
| `README.md` | 本文件 |
| `RULES.md` | 使用规则（任何会话用网站插件前必读）：下载按主题归档、操作网页、不记流水账 |

## 为什么页面脚本在宿主侧

客户端半边**只能是一个文件**：`dsh.client` 只认 `platform` / `inject` / `external` / `immediately`，
一个包只有一个 client 入口（`@deepseek-ai/dsh-client-modules` 的 `parseDshClient`），
且客户端里只准 `require('react')`——相对 require 会让整个应用起不来。
外壳 + 10 条命令塞不进单文件 600 行，所以按"超了就拆文件"把**页面语义**拆到 `src/page-scripts.js`：
脚本在宿主拼好（`(fn.toString())(args)`）随命令下发，客户端只负责执行。好处是页面语义与
`commands.js` 的契约住在同一侧，不会互相漂移。

## 边界（一句话）

**只在 Electron 桌面端生效**：用浏览器直接打开宿主页面时 `dshDesktop` 只剩 `{ protocolVersion: 1 }`，
插件报一次"不支持"、不造 webview（0.2.0 计划降级 iframe）；guest 由主进程锁死（无 preload、`sandbox`、
`disableDialogs`、打包版无 devtools），且只允许 http/https。

## 来源

本插件为原创实现，未复制外部代码。用到的桌面端契约（租约、`will-attach-webview` 门禁、guest 的
webPreferences）是**实读本机 `resources/app.asar` 得到的**，不是猜的。
