# webvault

**网页账号与固定操作配方**：把站点账号密码存进 DSH 凭据服务，把「固定操作」存成可复用的配方——
于是「这个网站的账号密码给你，帮我看一眼 XX、帮我点一下那个按钮」变成一句话。

> 本文件是该插件目录的**索引**：只记录本目录有什么，外加来源声明。

## 这个插件干什么

两件事，都不靠插件自己上网：

| 存什么 | 在哪里 | 谁去执行 |
| :--- | :--- | :--- |
| **站点**：短名 + 登录页 + 账号 + 密码 + 登录提示 | 账号/URL 在 `<DSH_HOME>/webvault/settings.json`；**密码只在凭据服务**（键名 `webvault/<site>`） | agent 拿到凭据后**自己**用 `browser_*` 工具登录 |
| **配方**：一条固定操作的有序步骤 + 成功判据 | 同一个 `settings.json` | 同上，agent 按步骤点 |

**插件本身不打开浏览器、不点任何按钮、不发任何网络请求。** 它只负责「记得住」：
记住账号密码（放在该放的地方），记住一条操作该怎么点（写成 agent 能读的方案）。
真正的操作由 agent 用 `browser_navigate` / `browser_snapshot` / `browser_click` / `browser_type` / `browser_read` 完成。

## 怎么用（三步）

1. **存账号** —— `webvault_site_set`：

   ```text
   site: oa            （短名，以后都用它）
   url: https://oa.example.com/login
   username: alice
   password: ······    （只写进凭据服务，settings.json 里一个字节都没有）
   notes: 有图形验证码，登录后要等 3 秒
   loginHints: ["用户名框：input[name=username]", "登录按钮：文本=登录"]
   confirm: true
   ```

2. **拿凭据、真去登录** —— `webvault_site_get`（要带 `reveal: true` 才回密码）：

   ```text
   webvault_site_get { site: "oa", reveal: true }
   ```

   拿到 url / 账号 / 密码 / 定位提示之后，agent 用 `browser_navigate` 打开登录页、
   `browser_snapshot` 看元素、`browser_type` 填账号密码、`browser_click` 点登录。
   **不带 `reveal: true` 时只告诉你「密码已存/未存」**，不会把密码放进对话。

3. **把固定操作记下来** —— `webvault_recipe_set`：

   ```text
   site: oa
   action: 查上周订单
   steps: [
     "导航 {{url}}",
     "填 input[name=username]={{username}}",
     "填 input[name=password]={{password}}",
     "点击 文本=登录",
     "点击 文本=订单",
     "读取 表格#list"
   ]
   expect: 表格里出现「上周订单」字样
   readOnly: true
   confirm: true
   ```

   以后一句话就行：「**帮我跑 oa 的『查上周订单』配方**」——
   agent 用 `webvault_recipe_get` 取出步骤（`{{username}}` / `{{password}}` / `{{url}}` 会被替换成已存的值），
   再照着用 `browser_*` 做一遍。

## 十个工具

| 工具 | 一句话 |
| :--- | :--- |
| `webvault_site_set` | 存/改一个站点（密码进凭据服务，配置进设置文件）；要 `confirm: true` |
| `webvault_site_get` | 取一个站点的**可执行登录信息** + 该站点配方清单；密码要 `reveal: true` |
| `webvault_site_list` | 列站点（site/url/账号/有没有密码/配方数）；**绝不回密码** |
| `webvault_site_remove` | 删站点，**连带它的配方和凭据服务里的密码**；要 `confirm: true` |
| `webvault_recipe_set` | 存一条固定操作（site + action + 有序 steps + expect）；要 `confirm: true` |
| `webvault_recipe_get` | 取分步配方（含判据），并把 `{{...}}` 占位符替换成已存的值 |
| `webvault_recipe_list` | 列配方（site/action/只读/步骤数/判据） |
| `webvault_recipe_remove` | 删一条配方；要 `confirm: true` |
| `webvault_configure` | 改非秘密设置（`defaultSite` / `timeoutMs` / `allowWritesInRecipes`），返回里密码只有布尔 |
| `webvault_status` | 排障：DSH_HOME、设置文件路径、站点数、凭据服务是否可用 |

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。**`dsh.bundle.patch` 是"能不能生效"的开关**；没有 `dsh.client`（本插件没有界面） |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行） |
| `index.js` | 宿主半边入口（`name` / `inject` / `apply`）；注册走 `ctx.effect`，卸载即摘除 |
| `src/settings.js` | 设置文件（`<DSH_HOME>/webvault/settings.json`）+ 凭据服务读写（密码只在凭据服务里）+ 字段规整 |
| `src/store.js` | 站点与配方的增删查：读-改-写串行化、删站点是级联、`{{...}}` 替换 |
| `src/tools.js` | 六个站点/设置/排障工具 + 全部工具注册入口 |
| `src/recipe-tools.js` | 四个配方工具 |
| `src/args.js` | 工具共用的小件：`confirm` 门、错误包装（含按值脱敏）、渲染块 |
| `src/redact.js` | 脱敏：`redact()` 按模式、`redactWith()` 按值；错误与日志里不出现密码 |
| `test/` | `node --test`，用临时目录做 DSH_HOME，**不联网、不碰真实凭据** |
| `README.md` | 本文件 |

## 安全与风险边界（**用之前先读这一节**）

1. **密码会经过对话上下文。** `webvault_site_get` 带 `reveal: true`、以及 `webvault_recipe_get` 填 `{{password}}` 时，
   密码就是模型上下文里的一段文字，会随会话记录落盘、进备份。
   **这是这个插件的核心取舍**：不把密码交给模型，模型就没法替你登录。想降低风险：
   给这些站点用**单独的、可随时改的弱权限账号**，别用你的主账号；用完就 `webvault_site_remove`。
2. **配方不是自动执行器。** 插件不会「跑」配方：它只把步骤和判据交出去，由 agent 理解并逐步操作。
   所以同一份配方，页面改版后可能失败——这时改配方，别改代码。
3. **不做验证码、不做扫码、不做二次验证绕过。** 遇到这些，插件能做的是**把情况说清楚**
   （`notes` / `loginHints` 就是干这个的），由人来完成那一步，或者让 agent 停下来问你。
4. **写操作配方默认被拒绝。** `readOnly: false`（会提交/保存/删除）的配方，必须在
   `webvault_configure` 里把 `allowWritesInRecipes` 打开才能存——"帮我看一眼"和"帮我提交一下"不是一个级别的承诺。
5. **密码不进设置文件、不进备份、不进日志、不进错误信息。** 设置文件里只有账号和 URL；
   想撤掉密码只有一条路：`webvault_site_remove`（或手动清凭据）。

## 装进 DSH

```powershell
plugin_manager(action="install_bundle", target="link:<本目录绝对路径>")
```

装好后不需要配置就能用：默认 `allowWritesInRecipes: false`、`timeoutMs: 30000`。


## 来源

本插件为**原创实现**，未复制任何外部代码，也没有引入任何 npm 依赖（只用 Node 内置的 `node:fs/promises`、`node:os`、`node:path`）。
设置与凭据的分层、`confirm`/只读两道门的措辞为原创实现。
许可证见 `LICENSE`（MIT）。
