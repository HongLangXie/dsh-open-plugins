# youdao

> ⛔ **已作废（2026-10-30，使用者授权）**：语雀插件（`plugins/yuque`）接管了同一职责——406 篇笔记已迁移到语雀；
> 全工作区仅 4 次调用且都发生在开发期。**代码保留供参考，不再启用、不装进任何 profile、不出现在 DSH。**
> 要恢复：在 profile 里 `install_bundle dsh-plugin-youdao` 即可（代码与 104 条测试都还在）。

把**有道云笔记**接进 DSH。**三条路**：**本地只读模式（0.4.0 起首选：直接读本机桌面客户端的
SQLite，不登录、不需要浏览器、不碰 cookie）**、浏览器会话模式（推荐在线读写）、cookie 模式（备选）。
列目录 / 读正文用哪条都行；新建与追加只能走线上两种模式——**本地库永久只读**。

> **版本 0.4.0**：新增本地只读模式（五个 `youdao_local_*` 工具），直接读
> `%APPDATA%\ynote-desktop`，不产生新的登录会话；0.3.0 的设置页与登录入口保持不变。

## 设置页：登录入口（先看这一节）

**设置 → 有道云笔记** 一页就够了，不用记工具名：

| 页面上有什么 | 干什么 |
| :--- | :--- |
| **登录状态**一行 | 绿点「已登录 · 账号 xxx」/ 灰点「未登录」/ 红「桥没连上」；旁边「刷新」重新读 |
| **账号 / 密码**两个框 + 「保存账号」 | 账号存 `settings.json`（非秘密，会显示回来）；密码只进**凭据服务**（`youdao/account`），界面不回显、留空表示不改 |
| **「打开登录窗口」**（主按钮） | ① 探活浏览器控制桥；② 桥不可用（不可达，**或**桥在跑但扩展没接上）就**自动拉起一个带扩展的 Edge**（固定 profile：`<DSH_HOME>/edge-dsh-profile`）；③ 导航到 note.youdao.com；④ 存过账号密码就**替你填表**（只填不点登录） |
| **「我已通过验证，检测一下」** | 让那个窗口自己回答「登录了没有」，成功就刷新状态行 |
| 底部一行小字 | 验证码/扫码**必须你本人完成**；会话存在专用 profile 里，下次不用再登录 |

流程：填账号密码 →「保存账号」→「打开登录窗口」→ 在弹出的窗口里过验证码/扫码 →
「检测一下」→ 状态变绿。之后所有 `youdao_*` 工具直接可用。

**边界（别跳过）**：

- **验证码/扫码不做绕过**：插件只负责把窗口打开、把账号密码填进去；人在窗口里完成验证。
  密码的**唯一用途**就是这一步填表，不是 API 凭据——请求的权限仍然只来自浏览器会话 cookie。
- **桥必须先能用**：桥来自 `@caob23/dsh-browser-control`（端口 9777），扩展目录默认
  `<DSH_HOME>/browser-control-extension/extension`。自动拉 Edge 只在 Windows 上找
  `Program Files` 里的 `msedge.exe`；找不到就把「手动打开一个装了扩展的浏览器」这条话给你。
- **不碰你正在用的 Edge**：新窗口是独立 `--user-data-dir`、`detached` 启动、不抢焦点；
  插件不会结束任何已有浏览器进程。
- **自动填表是尽力而为**：选择器是一组候选（`input[name="account"]`、`input[type="tel"]`…），
  页面改版就可能填不上；填不上只是要你手打一遍，不会让按钮失败。

## 本地只读模式（0.4.0 起首选：不登录、不碰 cookie）

**为什么首选**：它直接读有道云桌面客户端已经存在本机的 SQLite，**不创建新的登录会话**——
使用者担心的"登录新设备把手机挤下线"在这个模式下不会发生。它也不需要浏览器、不需要贴 cookie。
**写**仍然走线上两种模式（本地库在设计上就是只读的）。

**先跑 `youdao_local_status`**，它会给出：库在哪、`schemaVersion`、像不像在运行（`-wal` / 最近推送，
不枚举进程）、笔记/目录/回收站计数、正文总量、`warnings`。默认自动探测
`%APPDATA%\ynote-desktop`；客户端装在别处时用
`youdao_configure { localDbRoot: "D:\\某处\\ynote-desktop" }` 指过去（`localEnabled: false` 可整体关掉）。

| 工具 | 参数 | 返回 |
| :--- | :--- | :--- |
| `youdao_local_status` | — | `{ ok, dbRoot, dataDir, mainDb, contentDb, searchDb, schemaVersion, clientRunning, counts, bodyChars, lastModifiedAt, walBytes, warnings }` |
| `youdao_local_notebooks` | `includeTrash?` | 目录树 `[{ fileId, title, parentId, depth, noteCount, childCount }]`，深度优先；`noteCount` 是直接笔记数 |
| `youdao_local_list` | `notebook?`（名字子串或 fileId）、`q?`（标题子串）、`since?`/`until?`、`limit?`（默认 30，上限 200）、`offset?`、`includeTrash?` | `[{ fileId, title, notebook, notebookId, updatedAt, domain, size, hasBody }]`，按 `modifyTime` 倒序 |
| `youdao_local_read` | `fileId`、`maxChars?`（默认 20000） | `{ fileId, title, notebook, updatedAt, domain, bodyText, bodyFormat, source, truncated, totalChars }` |
| `youdao_local_search` | `q`（必填，≥2 字符）、`limit?`（默认 20，上限 100）、`notebook?` | `[{ fileId, title, notebook, updatedAt, snippet }]`，`snippet` 是命中处前后各 60 字符 |

**读之前知道这几件事**：

- **只读是结构保证的**：连接 `readOnly: true` + `PRAGMA query_only=1` + 8 秒 `busy_timeout`；
  不用 `immutable`（它会忽略 `-wal` 读到旧检查点）；源码里没有任何写 SQL / 写库目录的调用，单测有源码断言。
  （SQLite 只读连接可能自行维护 WAL 的 `-shm` 辅助文件，那是它的内部行为，不涉及笔记数据。）
- **`domain=1` 且有 `entryPath` 时，磁盘文件才是权威正文**：库里只是建索引时的副本，可能落后；
  先读文件，文件不存在/读不了才回退库（返回值的 `source` 会写 `entryPath` 或 `db`）。
- **正文是纯 UTF-8 Markdown/文本**，截断按**字符**（不是字节）；`encrypted=1` 的笔记本地没有可读正文，会明确报错。
- **搜索用 `LIKE` 扫正文**，不是 FTS `MATCH`：客户端的 FTS5 用了私有分词器，`MATCH` 会报
  `no such tokenizer: simple`。词至少 2 个字符；搜索库不在时自动退回内容库。
- **库是客户端的快照**：客户端没在跑时读到的是上次同步的数据（`status.warnings` 会提示）；
  它正在写时可能短暂等锁（8 秒后给可操作错误）。
- **需要 Node 22.5+**（`node:sqlite`）。旧 Node 只影响这五个工具，插件照常加载，浏览器会话/cookie 模式照常可用。

**写怎么办**：本地模式不提供写。新建/追加仍用 `youdao_note_create` / `youdao_note_append`，
并且要 `readOnly=false` + `confirm: true`（见下面"安全边界"）。

## 十八个工具

| 工具 | 干什么 |
| :--- | :--- |
| `youdao_session_ready` | **推荐入口**：给一段小探测脚本（有 `YNOTE_CSTK` 就调 `getByPath /`），判断"这个页面登录了没有"。只报布尔 |
| `youdao_session_script` | 给一个动作，返回 `{ url, script, expect, note }`；`script` 是可直接交给 `browser_evaluate` 的自包含脚本。**只生成文本** |
| `youdao_bridge_status` | 查本机浏览器控制桥（默认 `127.0.0.1:9777`）：通不通、扩展连没连上。连不上也如实返回 |
| `youdao_bridge_run` | **推荐执行入口**：用同一个脚本生成器，经桥在已登录的 `note.youdao.com` 标签页里跑，直接拿结果 |
| `youdao_auth_set` | 备选：存浏览器会话 cookie（`k=v; k=v` 或 JSON），必须含 `YNOTE_CSTK`。**`confirm: true`** |
| `youdao_auth_status` | 备选：用 `getByPath /` 探活。绝不回 cookie 原文 |
| `youdao_auth_clear` | 清除 cookie。**`confirm: true`** |
| `youdao_list` | 列目录（默认 `/`，`recursive` 默认关，`limit` 默认 100 上限 500） |
| `youdao_read` | 读正文（`path` 或 `id`）；`.md` 原样，XML/JSON/HTML 富文本降级成文字；默认截断 20000 字符 |
| `youdao_note_create` | 新建 **Markdown** 笔记（`domain=1`）。**写操作**：`readOnly=false` + `confirm: true` |
| `youdao_note_append` | 追加到 **Markdown** 笔记末尾：读 → **先备份** → 拼接 → 整篇写回。**写操作**：同上 |
| `youdao_configure` | 改非秘密设置（`timeoutMs` / `requestIntervalMs` / `readOnly` / `maxReadChars` / `bridgeEnabled` / `bridgePort` / `bridgeToken` / `localEnabled` / `localDbRoot`） |
| `youdao_status` | 排障：DSH_HOME、设置文件、凭据服务、cookie 是否已配、桥开关、本地模式开关、最近一次错误（已脱敏） |
| `youdao_local_status` | 本地库排障（**先跑它**）：库路径、`schemaVersion`、`clientRunning`、计数、正文总量、`warnings` |
| `youdao_local_notebooks` | 本地目录树（深度优先），可含回收站目录 |
| `youdao_local_list` | 本地笔记列表，按修改时间倒序；按目录/标题/日期/分页过滤 |
| `youdao_local_read` | 读本地笔记正文：`entryPath` 文件优先，按字符截断 |
| `youdao_local_search` | 本地正文搜索（`LIKE`），返回命中处前后各 60 字符 |

## 推荐：浏览器会话模式（不用复制 cookie）

**为什么不用 cookie**：cookie 等于整个账号权限，复制一次就要过一遍剪贴板与对话记录。
浏览器里那份会话本来就在，只要**在那个页面里**发同源 `fetch`，cookie 由浏览器自己带
（httpOnly 也不影响）——插件**不接触、不存储、不回显任何 cookie**。

**三步**：

1. **你自己在浏览器里打开 <https://note.youdao.com>，手动扫码/验证码登录**。插件不参与这一步，也拿不到你的密码。
2. `youdao_session_ready` → 把返回的 `script` 原样交给 `browser_evaluate` 跑一次。
   返回 `ok:true` 且 `loggedIn:true` 就说明"这个标签页能用"。
3. 之后每个动作都用 `youdao_session_script` 生成脚本（`action` 见下表），同样交给 `browser_evaluate`：

| `action` | 参数 | 得到什么 |
| :--- | :--- | :--- |
| `status` | — | `{ ok, rootId, rootName, loggedIn, cstkPresent }` |
| `list` | `path` / `dirId` / `recursive` / `limit` | 条目数组（id / name / isDir / modifiedAt / path） |
| `read` | `path` 或 `id`、`maxChars` | `{ name, format, text, totalChars, truncated }` |
| `create` | `folder`、`title`、`content` | 新 `fileId` 与路径（`WEB` + 32 位十六进制） |
| `append_read` | `path` 或 `id` | **只读**：`{ fileId, parentId, name, oldBody }`（先落本地备份用） |
| `append_write` | `fileId`、`parentId`、`name`、`body` | 用**完整新正文**整篇写回 |

**想过得自动化一点**：装了 DSH Browser Control 扩展时，用 `youdao_bridge_status` 确认桥与扩展，
再用 `youdao_bridge_run` 一步完成（除 `status` 外先 `nav` 到 note.youdao.com 再 `eval`）——
脚本由插件生成、插件执行，**仍然不经过模型的手**，也仍然不碰 cookie。
`youdao_session_script` 保留为兜底：扩展没装时，`browser_evaluate` 那条路照样能用。

**追加的正确姿势**（两种模式都一样）：`append_read` 拿原文 → 在本地备份到
`<DSH_HOME>/youdao/backups/` → `append_write` 写回完整新正文。`oldBody` 被截断
（`truncated:true`）时**不要写回**。

## 备选：cookie 模式（不想用浏览器时）

有道云的网页登录带**图形验证码**，没有任何可自动化的账号/密码接口，所以这条路只能是**贴会话 cookie**：

1. 浏览器里登录 <https://note.youdao.com>；
2. `F12` → **Application（应用）** → **Storage → Cookies** → `https://note.youdao.com`；
3. 找到 `YNOTE_CSTK`、`YNOTE_LOGIN`、`YNOTE_SESS` 三条，拼成一行：
   ```text
   YNOTE_CSTK=...; YNOTE_LOGIN=...; YNOTE_SESS=...
   ```
   （JSON 形式也接受：`{"YNOTE_CSTK":"...","YNOTE_SESS":"..."}`）
4. 调 `youdao_auth_set`（带 `confirm: true`），再用 `youdao_auth_status` 探活。

**`YNOTE_CSTK` 是必需的**：它的值同时是所有请求的 `cstk` 查询参数。缺了它，插件直接报错并说明去哪取。

**两条路的分工**：日常读写优先浏览器会话模式（零复制）；要"没有浏览器也能定时跑"
（例如别的工作区/无人值守）才用 cookie 模式——代价是那份 cookie 会过期，要重新贴。

## 安全边界（请先读这一节）

| 事实 | 后果 |
| :--- | :--- |
| **cookie 等于整个账号权限** | 谁拿到 `YNOTE_CSTK`，就能读写你的全部笔记。cookie 模式只进**宿主的凭据服务**（键 `youdao/cookie`），不进设置文件、不进日志、不进工具返回值 |
| **账号密码只用来填表** | 密码存凭据服务（键 `youdao/account`），只在「打开登录窗口」的自动填表里送进**那个人自己的登录页**；它不是 API 凭据，插件从不拿它调接口，也从不回显。请求的权限仍然只来自浏览器会话 cookie |
| **会话模式不碰 cookie** | 脚本在页面里现读 `cstk` 签名，只回 `cstkPresent: true/false`；插件、工具返回值、日志里都没有 cookie 值 |
| **桥的令牌不是秘密** | `bridgeToken` 默认 `dsh-local`，是桥写死的默认值，放 `settings.json`；它只证明"本机某个程序能发命令"，不携带账号权限 |
| **写操作改的是线上笔记** | 有道云没有撤销。cookie 模式的写工具被**只读模式**挡住并要 `confirm: true`；会话模式经 `youdao_bridge_run` 写的 `create` / `append_write` 走**同一道门** |
| **`youdao_session_script` 只出文本** | 它不执行、不发请求，所以它本身不设门；真正写的那一刻是 `browser_evaluate`/桥——这也是它把 `note` 写成"整篇覆盖、没有撤销"的原因 |
| **追加 = 整篇覆盖写回** | 追加前先把原文备份到 `<DSH_HOME>/youdao/backups/<笔记id>-<时间戳>.md`（cookie 模式由插件做；会话模式由 `append_read` 交给你做） |
| **接口有频率限制，阈值未公开** | cookie 模式的请求**串行**，两次之间至少 **300ms**；会话模式的脚本是一次性动作，别在循环里硬刷 |
| **cookie / 会话会过期** | 过期后请求失败，提示"可能已过期，请重新登录/重新贴"，不会静默返回空 |
| **本地只读模式不建立登录会话** | 直接读本机客户端 SQLite（`readOnly: true` + `PRAGMA query_only=1`），不登录、不碰 cookie，**不会让任何设备下线**；客户端正在写时最多等 8 秒锁 |
| **本地库内容永不写入** | 本地模式没有写工具、源码里没有写 SQL；新建/追加仍走线上两道门 |

## 支持的 / 不支持的

**支持**：本地只读模式（状态、目录树、列表、读正文、正文 `LIKE` 搜索）· 浏览器会话模式（探活、列目录、读正文、新建、只读取文再整篇写回）· cookie 模式（同上，除"会话模式"本身）· 递归列目录（有上限）· 三种富文本降级成纯文本 · 本地备份 · 桥排障。

**不支持**（有意为之，不是漏做）：

- **线上不搜索**：接口没有稳定的搜索端点可用，别猜；本地模式的 `youdao_local_search` 是另一件事（扫本机库，见上）；
- **不写本地库**：本地模式永久只读——不是"还没做写"，是不做；
- **不做 FTS `MATCH`**：客户端的 FTS5 用了私有分词器，`MATCH`/`snippet()` 一律报 `no such tokenizer: simple`；
- **不碰回收站**：删除/恢复都不做，误删的代价太大（本地模式可以**列出**回收站内容，但不改）；
- **不绕过登录验证**：账号密码**只用来填登录表单**（设置页那个窗口里），不是 API 凭据；
  图形验证码/扫码永远由人完成。也没有"令牌刷会话""免验证码"这类做法；
- **不删除、不移动、不改名**；
- **只往 Markdown 笔记里追加**：富文本（XML/JSON/HTML）的结构无法无损往返，硬写会把笔记写坏，所以直接拒绝；
- **不做富文本反序列化**：只降级成可读文本（会话脚本里是 `src/parse.js` 的精简版），保证"读得到"，不假装"编辑得了"。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。**`dsh.bundle.patch` 是它能不能生效的开关**；`dsh.client` + `exports["./client"]` 是设置页能不能挂上的开关 |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行） |
| `index.js` | 宿主半边入口（`name` / `inject` / `apply`）+ 设置页的 typert 注册与 `remote.youdao` |
| `client.js` | **设置页**（`settings.section`）：登录状态、账号密码、打开登录窗口、检测登录 |
| `src/panel-service.js` | 设置页的宿主半边：`status` / `saveAccount` / `clearAccount` / `openLogin` / `checkLogin` / `restartBridgeHint` |
| `src/account.js` | 账号名（设置文件）与密码（凭据服务 `youdao/account`）的读写，**密码只出不进返回值** |
| `src/edge.js` | 自动打开带扩展的 Edge（固定 profile、detached、不碰已有进程）+ 轮询桥 |
| `src/panel-scripts.js` | 在页面里跑的两段脚本：登录探测、自动填表（只填不点） |
| `src/settings.js` | 设置文件（原子写）、凭据服务里的 cookie/密码、时间/间隔/长度/桥端口/本地库路径的钳制 |
| `src/cookie.js` | cookie 输入解析与规范化（纯函数，不在错误里回显值） |
| `src/redact.js` | 脱敏唯一出口：cookie 值、`cstk` 参数、`Cookie` 头 |
| `src/client.js` | HTTP 层（cookie 模式）：四个端点、串行节流、超时、错误分类 |
| `src/paths.js` | 纯工具：笔记路径归一/拼接、条目形状归一、时间戳换算 |
| `src/parse.js` | 正文格式判定与降级（md 原样，xml/json/html 取文字） |
| `src/backup.js` | 追加前的本地备份（原子写） |
| `src/local-db.js` | 本地库探测（`%APPDATA%\ynote-desktop`）、只读连接、schema 校验、错误翻译、`node:sqlite` 动态加载 |
| `src/local-queries.js` | 本地库的 `SELECT` 与行映射：目录树、列表分页、搜索、snippet |
| `src/local-md.js` | 本地正文取值：`entryPath` 文件优先、按字符截断、Markdown/plain 判定 |
| `src/local-tools.js` | 五个本地只读工具（`youdao_local_*`） |
| `src/runtime.js` | 运行时装配、两道门、错误包装 |
| `src/tools.js` | 五个帐号/维护工具 + 注册入口（全部 18 个工具） |
| `src/tools-notes.js` | 四个笔记工具（list / read / create / append，cookie 模式） |
| `src/session.js` | 浏览器会话模式的公开 API：动作校验、参数钳制、`buildSessionScript` / `buildReadyScript` |
| `src/session-scripts.js` | 脚本里的公共积木（cookie 读取、`fetch`、响应归一）+ `JSON.stringify` 注入入口 |
| `src/session-bodies.js` | 六个动作的脚本正文（含 `parse.js` 的精简版） |
| `src/bridge.js` | 本机浏览器控制桥的客户端：`/api/status`（免鉴权）、`/api/command`（Bearer） |
| `src/tools-session.js` | 四个会话/桥工具（`session_*`、`bridge_*`） |
| `test/` | `node:test` 单测，**不联网、不开浏览器、不读真实数据**（注入 fetch 替身 + 内存版接口 + 临时 SQLite 夹具 + 假桥 + 假 spawn） |

## 装进 DSH 并验证

**本地只读（最快）**：`youdao_local_status`（看库与计数）→ `youdao_local_notebooks` →
`youdao_local_list` → `youdao_local_read` / `youdao_local_search`。`status.ok` 为 true 就说明库通了。

**设置页**：设置 → 有道云笔记 → 填账号密码 → 「保存账号」→「打开登录窗口」→ 窗口里过验证 →
「我已通过验证，检测一下」→ 状态行变绿。这一步过了，下面两条都可以不用走。

**会话模式**：浏览器登录 note.youdao.com → `youdao_session_ready`（`browser_evaluate` 跑一次）→
`youdao_bridge_status`（想自动执行时）→ `youdao_bridge_run { action: "list", path: "/" }`。

**cookie 模式**：`youdao_status` → `youdao_auth_set` → `youdao_auth_status` → `youdao_list`，四步都通就说明链路完整。

## 注意

- 插件运行时数据只放 `<DSH_HOME>/youdao/`（设置与备份），**不落在工作区里**；本地只读模式**不写库内容**
  （SQLite 可能自行维护 WAL 的 `-shm` 辅助文件，不涉及笔记数据）。
- **本地只读模式需要 Node 22.5+**（`node:sqlite`）；Node 24 会打一行 `ExperimentalWarning`，那是 Node 的提示，不是插件错误。
- `files` 里已包含整个 `src`，**新增源文件不用改 `package.json`**；只有在插件根加新文件才要补。
- 零依赖、免构建：只用 `node:` 内置模块与宿主服务。

## 来源

本插件的**代码是原创实现**，没有复制任何外部代码。接口端点与请求字段参考了以下两个 **MIT** 许可的开源项目：

| 项目 | 许可 | 借鉴了什么 |
| :--- | :--- | :--- |
| [DeppWang/youdaonote-pull](https://github.com/DeppWang/youdaonote-pull) | MIT | 端点路径与 `getByPath` / `listPageByParentId` / `sync?method=download` 的参数形态 |
| [h11128/youdaonote-sync](https://github.com/h11128/youdaonote-sync) | MIT | `sync?method=push` 的字段集合（`rootVersion` / `transactionId` / `req_from` 等）与新建笔记的 `WEB`+32 位十六进制 fileId 规则 |

**只借鉴端点与字段**：没有复制它们的代码、没有引入它们的依赖、也没有沿用它们的控制流。
本地只读模式的 schema 来自对**本机已安装客户端**的直接观察（`PRAGMA table_info` + 只读 `SELECT`），
没有引入任何第三方逆向代码。本插件额外的部分（两道门、备份、脱敏、串行节流、富文本降级、
会话脚本注入、桥客户端、本地只读库）都是为 DSH 的安全边界重新写的。
