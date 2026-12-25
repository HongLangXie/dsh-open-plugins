# dsh-plugin-cookie-guard

**本地鉴权 Cookie 防爆**：DSH 桌面宿主每启动一次，浏览器里就多一条**永不重用、30 天不过期**的
`dsh-auth-*` Cookie；攒到约 71 条（≈16KB）时，本地欢迎页请求会被 Node 的 `maxHeaderSize`
打成 `431 Request Header Fields Too Large`，桌面壳随后报 `Web authentication failed` 退出，
而且重试无效（启动不了 → 只能去清 Cookie）。

这个插件**不改官方文件、不改 Cookie 格式、不改有效期**，只在宿主自己处理请求时，把请求里带来的、
不属于当前 authority 的旧 `dsh-auth-*` 置为过期，让它们不再堆在请求头里。

## 为什么会这样（真机结论，2026-11-06 首次定位）

| 事实 | 证据 |
| :--- | :--- |
| 官方按 `dsh-auth-<base64url(sha256(host:port))>` 命名，`Max-Age` 默认 30 天 | `@deepseek-ai/dsh-client-connection` 的 `cookieName()` / `sessionCookie()` |
| 桌面宿主固定用 `--port 0` 启动 → 每次端口都变 → 每次都是一个**新名字** | `dsh-desktop-host/lib/index.js`：`runProfile(... args: ["--no-open","--host","127.0.0.1","--port","0"])` |
| 浏览器匹配 Cookie **不看端口**，旧名字全都会进同一个 `Cookie` 头 | 崩溃前的 Cookie 库：71 条、每条 228B、合计 ≈16.2KB |
| Node 默认 `maxHeaderSize` = 16384 → 超了就是 431 | 实测复现：71 条同样尺寸的 Cookie → `HTTP/1.1 431` |
| 431 → `!response.ok` → `throw new Error("desktop welcome: Web authentication failed")` | 桌面壳 `connectDesktopWelcome`（`lib/main.js`） |
| 官方校验只认**当前 authority 的那一个名字**，且 `payload.authority` 必须相等 | `authenticate()`；换端口的旧 Cookie 永远不可能通过 |

所以旧名字的 Cookie 对功能**毫无用处**，只是废数据；作废它们不改变任何行为。

## 2026-11-16：为什么装了这个插件还是崩了（必须读）

同一条根因第二次发作，而且这次是**连续 7 次启动失败**。查下来不是插件没生效，
而是**旧版的清扫时机结构上覆盖不到启动首请求**：

| 步骤 | 谁在请求 | 带 Cookie？ | 钩子能跑到？ |
| :--- | :--- | :--- | :--- |
| 宿主签发新 Cookie 并 303 | Node `fetch`（`authenticateWebHost`） | **否** | 能跑，但请求里没 Cookie → 清算列表为空 |
| 壳去读欢迎页 | Electron `net.fetch` + 完整 Cookie 罐 | **是（70+ 条）** | **跑不到**：431 在 C++ HTTP 解析层就返回了，JS 处理器根本不会执行 |

旧版只在「本次响应签发了新 `dsh-auth-*`」时清扫，而那一次请求正好不带 Cookie。
等真正带着 71 条旧 Cookie 的请求到来时，超限判定发生在 **Node 的 C++ 解析器**里，
任何 `request` 钩子都来不及跑 —— 于是每次启动都原样再撞一次。

本次实测数字（`%TEMP%\dsh-fix2\netlog2.json`，Chromium netlog）：

| 观测 | 值 |
| :--- | :--- |
| 该请求的 `byte_count`（请求头字节） | **16629**（> 16384 之前就已经被 16384 顶掉） |
| 全程 HTTP 响应 | 只有两条：`200` 与 `431 Request Header Fields Too Large` |
| 同一 Cookie 头里的 `dsh-auth-*` | **71 个不同名字**（每 2 秒级的历史端口一个） |
| 同目录 Cookie 快照（13:39:48 / 13:47:03） | 两次都是 **71 条**，全部 `host_key='127.0.0.1'` |

## 2026-11-24：为什么装了 0.2.0 还是崩了（第三次，根因在钩子的形状）

同一条根因第三次发作：又一次攒到 **71 条**，桌面壳报 `desktop welcome: Web authentication failed`。
这次不是时机问题，是**钩子挂在了一个宿主从不使用的 `writeHead` 形状上**：

| 事实 | 证据 |
| :--- | :--- |
| 旧 `attachGuard` 只处理 `writeHead(status, headersObject)` | `headersIndexOf(rest)` 拿不到头对象就 `return`，**整段清扫被跳过** |
| 宿主走的是 `res.setHeader(...)` + `writeHead(status)`（或 `res.end()` 触发的隐式头） | 那两处 `rest` 是空的 → `index === -1` → **每个响应都空转** |
| 插件照样报"已挂上" | `attached` 只看 `webServer.server` 有没有 `prependListener`，与"清扫是否真的执行"无关 |
| 真机实测（2026-11-24 19:1x，`127.0.0.1:50515`） | 发一条带「当前 authority 那一条 + 一条假旧名」的请求 → 响应 `401`、**0 个 `Set-Cookie`**、没有作废头 |

**修法（0.2.1）**：拿不到头对象时改用 `res.getHeaders()`（此时 `setHeader` 设的值都在里面），
清扫结果用 `setHeader('set-cookie', …)` 写回；拿得到就走原来的替换路径。新增 2 条单测钉住
「只 setHeader、writeHead 不带头对象」与「已有 Set-Cookie 不许丢」。

## 它怎么工作

1. 宿主起来后，在 HTTP 服务的 `request` 事件最前面挂一层钩子，包住每个响应对象的 `writeHead`；
2. 两条判据，取并集：
   - **① 签发时清扫**：响应里带了新的 `dsh-auth-*` → 作废请求里其它 `dsh-auth-*`；
   - **② 按 authority 清扫（2026-11-16 新增）**：从请求的 `Host` 头算出当前那一条的名字
     （`authCookieNameFor()`，与官方 `cookieName()` 逐字符一致）；**只有当这条确实出现在
     请求的 `Cookie` 头里**时才作废其余全部 —— 那证明这次请求属于当前会话，
     其余同前缀名字必然来自历史端口；
3. 把要作废的名字追加 `name=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970...` —— 浏览器收到即删；
4. **正在签发的那条永不作废**（否则刚签的会话会被自己删掉）；
5. 算不出 authority、或当前那条不在请求里 → **一条都不动**（宁可不清，也不误伤有效会话）；
6. 钩子内部任何异常都放行，不影响页面。

这样即使连续启动 100 次，Cookie 罐里也只会留下**当前这一个**：渲染进程的普通请求
（页面、API）就会把历史名字清掉，不必等下一次签发。

## 边界（有意为之）

- **不修官方**：不动 DSH 安装目录、不 patch 官方源码，避免升级冲突；官方哪天修了（比如名字只用 hostname，或启动时清理），这个插件变成无害的空转。
- **不缩短有效期**：不改 `cookieMaxAgeDays`，长期开着的会话不会因为 Cookie 过期而掉登录。
- **官方接口变了就降级**：拿不到 `webServer.server` 时只记一条 warn，`cookie_guard` 工具会显示"未挂上"和原因。
- **救不了已经爆掉的罐子**：如果 Cookie 头已经超过 16384，第一次请求在 C++ 层就被 431，
  钩子跑不到 —— 那种情况必须手动清一次库（见下）。修好之后它不会再涨回去。
- 只管 `127.0.0.1` 这一层（桌面壳和本机浏览器）；站点自己的 Cookie 不碰。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `index.js` | 宿主入口：挂钩子、注册只读工具 `cookie_guard` |
| `src/guard.js` | 纯逻辑：算名字（`authCookieNameFor`）、两条判据、合并响应头、包 `writeHead` |
| `test/guard.test.mjs` | 19 条单元测试，含 2026-11-16 事故回归（71 条 → 只留当前那条） |
| `test/tool.test.mjs` | 5 条工具契约测试（schema 单 type、必填字段齐） |
| `cordis.patch.yml` | 图层：`insert` 一行 `cookie-guard` |
| `package.json` | 包声明（`dsh.bundle.patch` 决定能不能生效） |

## 验证

```text
cookie_guard()                 # 只读：attached 是否为 true、至今作废了几条
```

真机判据：重启后 `attached: true` 且 `expired` 会随启动次数增加；再次启动后
`Cookies` 库（`%APPDATA%\@deepseek-ai\dsh-desktop\Network\Cookies`）里 `127.0.0.1` 的
`dsh-auth-*` 只剩 1 条左右。

## 应急：罐子已经爆了、应用起不来

必须先**完全退出**桌面版（Chromium 对 Cookie 库独占，运行时 sqlite 打不开：
`mode=ro` / `immutable=1` / `FileStream` / `esentutl` 实测全部失败），再跑：

```powershell
# 本机上已放好（不随插件分发，属运维脚本）：
C:\\Users\\<你>\.dsh\dsh-cookie-reset.cmd
```

脚本会先备份整库为 `Cookies.bak-<时间戳>`，再删 `127.0.0.1` 上的 `dsh-auth-*`，
最后报告删了几条。实测：71 条 → 0 条。

## 回退

从 profile 的 `dsh.profile.bundles` 去掉 `dsh-plugin-cookie-guard` 再重启即可。

## 来源

本插件为原创实现，未复制外部代码。
