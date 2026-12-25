# github

**把 GitHub 接进 DSH**：多账户（多个 PAT 别名）、仓库 / issue / PR / Actions 的只读查询，以及**受控**的写操作（开 issue、发评论）。默认只读，写操作要过两道门。
设置里有一页「GitHub」：贴一次只读 PAT 就能用，令牌只进宿主凭据服务。

> 本文件是该插件目录的**索引**：只记录本目录有什么，外加来源声明。

## 这个插件干什么

| 能力 | 工具 | 读写 |
| :--- | :--- | :--- |
| 存一个账户：`alias` + PAT（可选 `apiBase` / `login` / `default`） | `github_account_add` | 写（改宿主凭据，要 `confirm: true`） |
| 列已存账户（alias / login / apiBase / 是否默认 / token 是否已配置） | `github_accounts` | 读（离线，**绝不返回 token**） |
| 删一个账户（连同它的 PAT） | `github_account_remove` | 写（要 `confirm: true`） |
| 改非秘密设置（`readOnly` / `defaultAccount` / `timeoutMs`）并回显 | `github_configure` | 只读查询免费；改设置要 `confirm: true` |
| 用某账户调 `GET /user`：login / 名字 / 公开仓库数 / 剩余 rate limit | `github_whoami` | 读（**"通不通"的自证工具**） |
| 列仓库（自己的或某个组织的），`q` 本地过滤、`visibility`、`limit` | `github_repos` | 读 |
| 单个仓库详情（stars / 默认分支 / 开放 issue 数 / 最近 push / topics / 许可） | `github_repo` | 读 |
| 列 issue（**滤掉混进来的 PR**），`state` / `labels` / `q` / `limit` | `github_issues` | 读 |
| 列 pull request（draft / head→base / 合并时间） | `github_prs` | 读 |
| Actions 运行状态（分支 / 事件 / 状态 / 结论 / 时间），可按分支过滤 | `github_actions` | 读 |
| 开 issue | `github_create_issue` | **写**（`readOnly=false` + `confirm: true`） |
| 给 issue/PR 加评论 | `github_comment` | **写**（同上两道门） |

每个工具都接受可选的 `account`（账户别名，不填用默认账户）与 `timeoutMs`（毫秒，默认 30 秒，上限 120 秒）。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。`dsh.bundle.patch` 是"能不能生效"的开关，`dsh.client` 是设置页那一半的开关（必须有 `exports["./client"]`，否则宿主永远装不上客户端半边） |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行） |
| `index.js` | 宿主半边入口：注册 12 个工具 + 挂设置页服务（`remote.github`、6 个面板方法、`bindPanelService()` 的 `typertRemote` 绑定） |
| `client.js` | 客户端半边：设置里那一页（惰性 CJS 工厂，**只 `require('react')`**） |
| `src/settings.js` | 设置文件（`<DSH_HOME>/github/settings.json`，多账户 + readOnly + timeout）+ 凭据服务读写（PAT 只在这里，键 `github/<alias>`） |
| `src/http.js` | 唯一的出网口：四个必需头、超时、拒绝重定向、**限流识别（带重置时间）**、错误分类与脱敏 |
| `src/redact.js` | 脱敏与截断：`redact()` / `maskExact()` / `redactUrl()`，token 进不了错误文本与日志 |
| `src/api.js` | REST 适配：每个能力的请求形状 + **精简后**的返回形状（缺失字段一律 `null`） |
| `src/tooling.js` | 三个工具模块共用的东西：`createRuntime()`、`fail()`、两道门（`assertNotReadOnly` / `assertConfirmed`）、`nullable()`（见「边界」最后一条） |
| `src/account-tools.js` | 四个账户/设置工具 |
| `src/query-tools.js` | 六个只读查询工具 |
| `src/write-tools.js` | 两个写工具 |
| `src/tools.js` | 只做编排：把上面三个模块注册到同一个 runtime，返回一个反注册函数 |
| `src/panel-service.js` | 设置页的宿主半边：`status` / `saveAccount` / `removeAccount` / `testAccount` / `toggleDefault` / `setReadOnly`；方法**直接返回裸值**、失败 throw 带 `code`（信封由网关加） |
| `test/` | `node --test`，**全部用假 HTTP / 假凭据 / 假 React**（没有一个测试连真实 GitHub） |
| `README.md` | 本文件 |

## 装进 DSH

```powershell
plugin_manager(action="install_bundle", target="link:<本目录绝对路径>")
```

装好后有两条路，**推荐第一条**：

### 1. 设置页「GitHub」（Web UI）

设置 → **GitHub**，页面上四块：

| 区域 | 能做什么 |
| :--- | :--- |
| 顶部状态行 | `N 个账户 · 默认 xxx · 只读开/关`；只读开关（关掉要**再点一次确认**） |
| 已存账户表 | 别名 / 登录名 / 令牌（已配 / 未配）/ 默认标记；每行「测试」「设为默认」「删除」（删除也要**点两次**） |
| 新增区 | 别名 + PAT（password 输入，只写不读回）+ 可选 API 根 + 勾「设为默认」→「保存并测试」 |
| 底部小字 | 令牌只进凭据服务；最小权限：Metadata 必读 + Contents / Issues / Pull requests / Actions 全 Read |

GitHub **没有**"账号密码登录"：这一页要的就是一个只读 PAT（classic 的 `ghp_…` 或 fine-grained 的 `github_pat_…`）。
保存后会立刻调一次 `GET /user` 自证：看到 login 与剩余额度就是通了；401 会直接说"令牌不对"，403 + 剩余 0 会给出重置时间。

### 2. 全走工具（不依赖 Web UI / 无设置页的 profile）

1. `github_account_add({ alias: "work", token: "ghp_…", confirm: true })` —— 第一次存的账户自动成为默认。
2. `github_whoami({})` —— 自证：login 是谁、还剩多少额度。401 就是 token 不对，403+剩余额度 0 就是被限流。
3. 要写就先 `github_configure({ readOnly: false, confirm: true })`；然后写调用**各自仍要** `confirm: true`。

两条路改的是**同一份**设置（`<DSH_HOME>/github/settings.json` 与凭据服务 `github/<alias>`），可以混用：

多账户：`github_account_add({ alias: "personal", token: "…", confirm: true })`，之后任何工具加 `account: "personal"` 就换身份。GitHub Enterprise 用 `apiBase: "https://你的主机/api/v3"`。

## PAT 权限（最小够用）

| 想做的事 | classic PAT | fine-grained PAT |
| :--- | :--- | :--- |
| 读公开仓库 | 无需 scope（但**私有仓库**要 `repo`） | Repository access 选中仓库；`Contents: Read` + `Metadata: Read` |
| 列组织仓库 | `read:org`（`repo` 也够） | 组织与仓库的 `Administration`/`Metadata: Read`（能看到的仓库才列得出来） |
| 读 issue / PR | `repo`（公开仓库可用 `public_repo`） | `Issues: Read`、`Pull requests: Read` |
| **开 issue / 发评论** | `repo` 或 `public_repo` | `Issues: Read and write` |
| 看 Actions 运行 | `repo`（Actions 读包含在内） | `Actions: Read` |

- `Metadata: Read` 是 fine-grained token 的强制项，不勾它连仓库都读不到。
- **权限不足时 GitHub 常回 404 而不是 403**（它不告诉你私有仓库存在）。所以 `github_repo` 的 404 不一定是"仓库名写错"。
- 未认证 60 次/小时，认证后 5000 次/小时；限流错误里会写**重置时间**。

## 边界

- **只调 REST API**（`https://api.github.com`，或企业版 `https://主机/api/v3`），协议版本头固定 `2022-11-28`。
- **不 clone、不 push、不改文件、不跑 workflow、不合并 PR、不删 issue** —— 本插件没有这些工具，也不打算有。
- **不存 token 到 `settings.json`**：token 只进宿主凭据服务（`github/<alias>`，记录形状 `kind: api-key` + `key`）；设置文件里只有 alias / login / apiBase。
- **不模拟浏览器、不爬网页**：网页上的东西（通知、Projects、Discussions）不在本期范围。
- **设置页有客户端半边**（`client.js` + `package.json` 的 `dsh.client`）：它只画进 `settings.section` 一个槽位，**只 `require('react')`** —— 客户端半边里任何别的 `require` 在浏览器里都解析不了，会把整个应用带下去。宿主半边的 6 个方法由 `panelInvocations()` 描述，与 `client.js` 的 `REMOTE` **逐字段一一对应**（`test/panel-contract.test.mjs` 盯着）。
- **面板方法返回裸值、失败 throw 带 `code`**：`{ok,value}` / `{ok,error:{code,message}}` 这层信封由网关加，插件自己再包一层就会让界面读不到值；零参方法（`status`）必须**零实参**调用（网关按 JS 参数个数校验，多传一个 `undefined` 也会被拒）。
- **`testAccount` 的失败是返回值、不是抛错**：401 / 限流 / 网络失败都回 `{ok:false, code, message, hint, resetAt}`，页面要靠这句话告诉人原因；只有"别名不存在"这种页面 bug 才 throw。
- **设置页没有在真实浏览器里点过**（本机浏览器控制扩展一直 offline）：客户端半边只经过 `test/client.test.mjs` 的假 React + 假 `remote.github` 验证（渲染树、参数个数、两次确认、降级渲染）。真机第一次打开若异常，先看宿主日志里 `remote.$mount` 那一行。
- **`output.schema` 只写宿主认的那一小撮 JSON Schema**：可空字段一律走 `nullable('string')`（落到 schema 上就是 annotation-only，只有 `description`），**绝不要写 `type: ['string', 'null']`**。
  宿主 `ctx.tools.register()` 会按"单个 type 字符串"校验 `output.schema`，联合类型直接抛 `unsupported JSON schema: … type must be a single type string (type arrays are not supported)`（code `UNSUPPORTED_SCHEMA`）；
  抛点在 `apply()` 里，所以**一处联合类型就让 12 个工具全部注册不上**——2026-10-21 真机症状就是工具面里一个 `github_*` 都没有。

## 三条必须知道的规矩

1. **凭据只进凭据服务**：不进设置文件、不进备份、不进日志、不进错误信息、任何返回值都不回显。
   记录形状必须是宿主承认的 `kind: api-key` + `key`；多写字段会让 `.credentials.yaml` 在下次启动整份解析失败。
2. **默认只读**：`readOnly: true` 时两个写工具直接拒绝，并告诉人怎么打开（工具侧 `github_configure` + `confirm: true`；设置页的「关闭只读」要**再点一次确认**，面板方法 `setReadOnly` 的 `confirm: true` 是同一道门）。
3. **写操作必须 `confirm: true`**：与 `residue` 的"清空"、`sentinel_clear` 同一套规矩；缺它就在**发请求之前**拒绝（测试用计数假 fetch 钉住"一个请求都没发"）。

## 来源

本插件为原创实现，**未复制任何外部实现**，也没有引入任何 npm 依赖（只用 Node 内置 `fetch` 与 `node:` 模块）。协议依据是 GitHub 官方 REST API 文档（API 版本 `2022-11-28`）。许可证见 `LICENSE`（MIT）。
