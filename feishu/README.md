# feishu

飞书云文档：只读地看「我是谁、有哪些文档、某篇正文是什么」，一次填好配置，以及主界面里的「飞书」页签。

## 状态

已落地：十八个工具 `feishu_status` / `feishu_auth` / `feishu_configure` / `feishu_search` / `feishu_read` + 五个**写**工具 `feishu_create_doc` / `feishu_append_text` / `feishu_delete_doc` / `feishu_upload` / `feishu_daily`（`count` 默认 20、上限 50；`maxChars` 默认 20000），加主界面「飞书」页签（`conversation.view`，order 40）：未连接或授权过期时是授权卡，已连接时是文档列表 + 正文框。

- **页签里能直接记笔记**（2026-10-31 接线）：`保存` = 无 id 时新建（要标题 + 正文）、有 id 时把正文**追加**到该文档（飞书 docx 没有"整篇替换且保留历史"的接口，所以按钮叫保存、提示写"已追加"）；`新建` 清空面板；`删除` 两段确认后移入回收站（对应 `deleteDoc` 远程方法，契约与宿主逐字一致）。
- **记笔记的定位**：飞书 docx 不支持 Markdown，也不给"整篇替换"，所以笔记是**纯文本追加存储**（Markdown 原样保留），在 DSH 里看的时候由对话/预览按 Markdown 渲染；写作入口就是 `feishu_daily`。
- 授权走 **OAuth v2**（`accounts.feishu.cn` 的 authorize 页，换码与刷新都在 v2 token 端点）；令牌只落 `<DSH_HOME>/feishu/session.json`。refresh_token 有效期 7 天（`refresh_token_expires_in=604800`）：过期后 `status()` 返回 `reauthRequired: true`，页签显示「飞书授权已过期」卡片并自动打开一次官方授权页，授权回调落盘后自动恢复。
- appSecret 只进宿主凭据服务（键 `feishu/app-secret`）；`<DSH_HOME>/feishu/settings.json` 只存非秘密设置，永不存秘密。
- 页签的 Remote 服务在 `src/panel-service.js`；`index.js` 用动态 import + try/catch 装载（缺文件时页签降级，十六个工具照常）。

## 十八个工具

| 工具 | 说明 |
| :--- | :--- |
| `feishu_status` | 报「是否已授权 / 登录名 / 目标位置」，**绝不回令牌**；未授权时不发请求 |
| `feishu_auth` | 生成授权 URL（浏览器打开后点一次「授权」即可） |
| `feishu_configure` | 一次填好配置：`appId` 与 `targetFolderToken` 写进 `<DSH_HOME>/feishu/settings.json`（**非秘密**）；`appSecret` **只写进宿主凭据服务**（键 `feishu/app-secret`），**永不回显、不落设置文件**；`targetFolderToken` 传空串表示清空 |
| `feishu_search` | 关键词搜索云文档，返回 `{id,title,type,url,updatedAt}`（`id` 是 `docs_token`，可直接读） |
| `feishu_read` | 读一篇文档的正文，`maxChars` 截断并如实标 `truncated` |
| `feishu_create_doc` | **写**：新建一篇 docx（标题必填、`folder` 可选）。两道门：调用里 `confirm: true` + token 带 `docx:document` 写权限 |
| `feishu_append_text` | **写**：往文档末尾追加一段纯文本（一次一段）。同样要 `confirm: true` |
| `feishu_delete_doc` | **写（不可撤销）**：把文档移进回收站（`DELETE /drive/v1/files/{token}?type=docx`，飞书界面的删除就是它）。要 `confirm: true`；飞书侧是异步的，返回 `taskId`，删完用 `feishu_search` 复核 |
| `feishu_upload` | **写**：把本机一个文件上传到云空间（`drive/v1/files/upload_all`，单文件 ≤ 20MB）。要 `confirm: true`；**实测 `drive:drive` 权限已足够**（2026-11-02 真机：上传拿到 file_token、删除被接受），不需要额外的 `drive:file`。超 20MB 直接拒绝（飞书要分片上传，本插件不做，绝不半截上传） |
| `feishu_daily` | **记笔记**（推荐日常用这个）：`kind=work` → 每月一篇 `YYYY-MM 工作日志`；`kind=daily` → 每天一篇 `YYYY-MM-DD 日常`。不存在自动新建，同期间重复调用**追加到同一篇**（本地索引 `<DSH_HOME>/feishu/notes.json` + 标题精确匹配兜底，索引丢了也不会重复建）。**正文按纯文本原样存**（Markdown 语法不丢），要 `confirm: true` |
| `feishu_create_folder` | 建一个文件夹（面板里就是「笔记本」）：`name` + 可选 `folderToken`（父目录） | 要 `confirm: true`；返回 token 交给 `feishu_move_doc` / `feishu_create_doc` |
| `feishu_move_doc` | 把云文档/文件移到某个文件夹：`id` + `folderToken` + `docType`（默认 docx） | 要 `confirm: true`；`docType` 必须是真实类型（sheet/bitable/file/folder），传错会报错不猜 |
| `feishu_replace_doc` | **把一篇文档的正文整篇换掉**（先删原块再写新内容；失败尽力写回旧正文） | 要 `confirm: true`；与 `feishu_append_text`（追加）区分开 |
| `feishu_reindex` | **重建本地笔记索引**：走一遍笔记本树，把 `id/标题/路径/类型/关键词` 写进 `<DSH_HOME>/feishu/index/`（另有 `INDEX.md` 用法说明与 `RULES.md` 写作规则） | 有界：默认 40 个文件夹 / 800 篇 / 深度 4，超了标 `truncated`；只读飞书、只写本机 |
| `feishu_locate` | **快速定位**：查本地索引（标题精确/前缀/子串、关键词、笔记本路径），返回 token 与「为什么命中」 | 索引过期（脏或 >30 分钟）会先自动重建一次；只读 |
| `feishu_merge_docs` | **合并两篇同名文档**：`from` 正文并入 `into`，成功后把 `from` 移进回收站 | 要 `confirm: true`；先拼内容并写入成功，才删源文档 |
| `feishu_import_apply` | **执行迁移计划**：按 `boxPath` 建笔记本树，再逐篇建文档（标题=笔记标题、正文=原内容）；分批（limit）、可续跑、同名跳过 | 要 `confirm: true`；`retireOld` 顺带把旧文档删进回收站 |
| `feishu_sync_local` | **云端 → 本地镜像**：把有变化的笔记拉到 `<DSH_HOME>/feishu/notes/…`（一篇一个 .md），再重建本地索引与页面 | 只写本机、只读飞书，不需要 confirm；`force` 可全量重拉 |

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。**`dsh.bundle.patch` 是它能不能生效的开关**；`files` 决定装出来的包里带哪些文件 |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行，id `feishu`） |
| `index.js` | 宿主半边入口（`name` / `inject` / `apply`）：注册十六个工具，并把页签的 Remote 方法注册给 `typert` |
| `client.js` | 客户端半边：「飞书」页签的界面与 Remote 描述表（方法/参数必须与 `index.js` 逐字一致） |
| `src/settings.js` | 设置与会话的落盘：`<DSH_HOME>/feishu/` 下两个文件路径、原子写、拒绝写秘密 |
| `src/auth.js` | OAuth v2 用户授权：授权链接、换码、刷新（刷新会轮换 token，必须同一次写回） |
| `src/http.js` | HTTP 传输层：串行 + 最小间隔、超时、非 2xx 或 body `code != 0` 判失败、错误里脱敏 |
| `src/api.js` | 飞书业务 API 封装（搜索 / 文档 / 用户信息），本文件自己不联网；缺的字段一律 `null` 不 `undefined` |
| `src/tools.js` | 五个工具的名字、参数 schema、错误包装与额定上限（`count` 封顶 50）；其中 `feishu_configure` 会写配置（秘密只进凭据服务） |
| `src/panel-service.js` | 页签的 7 个 Remote 方法（status / authUrl / authPoll / search / list / getDoc / saveDoc）与 `typertRemote` 绑定 |
| `src/panel-shared.js` | 按 `dshHome` 缓存页签服务实例：页签与 `feishu_auth` 共用同一个授权尝试与回调监听 |
| `test/` | 五个离线单测：`settings` / `auth` / `http` / `api` / `client` 各一个 `.mjs` |
| `README.md` | 本文件 |

## 装进 DSH 并验证

## 注意

- **新增了目录或文件，要同步加进 `package.json` 的 `files`**，否则装出来的包里会缺文件，症状是"在我这能跑、在别处不跑"。
- 不要手抄别的插件来改；要新插件就用 `pnpm run new <名字>`；代码语言跟随文件既有风格（本文件是中文，源码注释可以中文）。

## 来源

本插件为原创实现，未复制外部代码。
（日后若借鉴了外部实现，必须在这里补：来源仓库地址、许可证、复制了哪一部分 —— 见插件根 `README.md` 1.4。）

## 页签：阅读与写入入口（0.4.0 起）

飞书只当**云存储**，页签才是入口，所以它做三件事：

**定位（2026-11-03 定稿）**：页签是**简单笔记本**——像有道云那样：笔记本 → 笔记 → 读/写。
飞书的复杂能力（表格、多维表格、知识库、上传、批量迁移、建文件夹/挪文档）**不放在面板上**，
而是由 **AI 通过插件的工具**去执行。面板只显示 `folder` 与 `docx`，其余文档数如实标在底部
（「隐藏 N 个非笔记文档，AI 可处理」）。

| 能力 | 怎么做 | 边界 |
| :--- | :--- | :--- |
| **目录树** | 列表里 `type=folder` 的行可点进去；顶部面包屑 `根目录 › A › B` 每一段都能跳；`返回上级` 一步一层 | 起点是配置的 `targetFolderToken` |
| **Markdown 渲染** | 宿主把正文解析成**块**（`src/markdown.js`），页签只负责画：标题/段落/行内粗斜码删链/围栏代码/嵌套列表/引用/表格/分隔线；可切 `阅读` ↔ `源码` | 页签**只用 React 文本节点**，没有 `dangerouslySetInnerHTML`；`link` 只放行 http(s)/mailto |
| **本地缓存** | `getDoc` 先看 `<DSH_HOME>/feishu/cache/<docId>.json`，`cacheTtlMinutes`（默认 **30**，1~10080）内直接给缓存并标 `cached` / `fetchedAt`；`强制刷新` 绕过缓存，`清缓存` 走 `clearCache('all')` | 单篇上限 **4 MB**（超了不缓存）；损坏条目当"没缓存"；文件名按 `[A-Za-z0-9_-]` 消毒 |

页签上常显 **`缓存 N 分钟前 · 30 分钟后过期`**（或"刚从飞书取回"），每 30 秒刷新这个相对时间。

### 为什么解析放在宿主侧

页签那一半有两条硬约束：**只能 `require('react')`**、**单文件 ≤600 行**。
所以 Markdown 解析、缓存读写都在 `src/`（`markdown.js` / `cache.js`），页签拿到的是结构化块数组——
渲染器因此很小，解析逻辑也能被 `node --test` 直接覆盖（`test/markdown.test.mjs` 22 条、`test/cache.test.mjs` 8 条）。

## 阅读主题（0.6.0）

阅读区顶部一排主题 chip，选中即刻生效，选择记在浏览器 `localStorage['feishu.theme']`：

| 主题 | 观感 | 关键取值 |
| :--- | :--- | :--- |
| **跟随** | 完全用宿主配色，不覆盖任何变量 | 空 palette |
| **纸张**（默认） | 米白底、衬线字、暖棕强调，像纸质笔记 | `bg #fbf7ee` / `fg #2a2721` / `accent #b0702f` |
| **暗色** | 深灰底、浅字、蓝色强调，夜里看不刺眼 | `bg #17181c` / `fg #d7dae0` / `accent #7aa2ff` |
| **霓虹** | 近黑底、青色强调、粉色标题，深色高对比 | `bg #0d0f1a` / `accent #22d3ee` / `heading #f472b6` |
| **墨白** | 纯黑白、无圆角、衬线字，最克制 | `bg #ffffff` / `radius 2px` |

实现：主题只给**正文容器**挂一组 CSS 自定义属性（`--fk-bg/fg/accent/code/border/heading/font/radius`），
`M` 里每条样式都写成 `var(--fk-x, 回退值)`。所以换主题只重绘正文（标题、代码、引用、表格一起变），
**不动外围布局**，也不需要重渲染内容块。

配合**笔记本图标**：侧栏按名字映射 emoji（工作💼 技术🔧 学习📚 生活🌿 AI🤖 云服务☁️ UI设计🎨 项目🚀 未分类📥），
笔记行用 📝，扫一眼就能区分。

## 头部控件与「实时」模式（0.7.0）

头部只有两个下拉 + 一个收起按钮，不再堆九颗 chip：

| 控件 | 内容 | 说明 |
| :--- | :--- | :--- |
| 主题下拉 | 跟随 / 纸张 / 暗色 / 霓虹 / 墨白 | 当前项打 ✓，选择存 `localStorage['feishu.theme']` |
| 模式下拉 | **阅读** / **源码** / **实时** | — |
| `«` 收起按钮 | 收起本插件列表 + 调宿主 `layout.toggleSidebar()` | 两边一起收/一起展开；宿主没有 layout 服务时只收自己那半 |

### 实时模式

- 正文照常渲染；**点任意一块**，那一块变成小编辑器（带这一块的 Markdown 原文），下面实时显示它的渲染结果；
- 改动按块的 `start` / `end` 偏移**精确拼回全文**（宿主 `parseWithSource` 给的位置），再请宿主 `preview(text)` 重新解析；
- `Esc` 取消、`Ctrl+Enter` 或失焦提交；
- **不写飞书**：`保存` 仍是唯一写入路径（飞书 docx 没有"整篇替换"接口，保存=追加，提示也这么说）。

### 自动换行

代码块用 `white-space: pre-wrap` + `word-break: break-word` + `overflow-wrap: anywhere`，表格单元格同样允许断词——长行不会再横向跑出界面。

## 侧栏与实时编辑（0.7.1）

- **不再有自建收起按钮**：`layout` 只暴露动作、没有状态，所以列表**按宽度自动跟随**——`ResizeObserver` 记住首次宽度，面板变宽超过 80px（即 DSH 左侧栏被收起）时自动收起笔记列表，恢复时自动展开。
- **实时模式是原地编辑**：点中的块变成 `contentEditable` 并显示**它的 Markdown 原文**（排版仍是该块的样式，所以标题看起来还是标题）。删一个 `#` 就是降一级，删空就回退正文；失焦提交，按块的 `start/end` 偏移拼回全文，再由宿主 `preview(text)` 重新解析。**不写飞书**。
- **本地草稿（记事本语义）**：正文变化 400ms 后写入 `localStorage['feishu.draft.<docId>']`；再次打开优先本地草稿并提示；保存成功后清除。刷新/崩溃不丢输入，飞书只在点保存时同步。

## 保存语义：覆盖，而不是追加（0.8.0）

- **面板的「保存」= 让飞书上的文档变成你眼前这一份**：宿主 `api.replaceDoc` 先删掉文档根级的全部内容块，再写入当前正文；
  失败时会把旧正文尽力写回，并且把原始错误报出来（不会留下空壳）。
- 想**追加留痕**时用工具 `feishu_append_text`（语义没变）。
- 覆盖能力也开给了 AI：`feishu_replace_doc`（要 `confirm`），适合"把这篇换成新内容"。
- **查看模式（阅读/源码/实时）是全局偏好**：存在 `localStorage['feishu.mode']`，切换笔记不会跳回「阅读」。

## 覆盖前的旧版快照（0.8.1）

覆盖会删掉旧正文，所以面板保存前会**自动留一份旧版**：在同一文件夹里建
`原标题 · 旧版 2026-11-03 16:40`，内容是覆盖前的全文。它只在**你保存**时产生，不需要点任何按钮。

**两份限制同时生效**（`feishu_configure` 可改）：

| 设置 | 默认 | 含义 |
| :--- | :--- | :--- |
| `backupVersions` | **3** | 每篇笔记最多留几份旧版（0 = 完全不留） |
| `backupRetentionDays` | **7** | 超过这么多天的旧版**一律清掉**（0 = 不按时间清） |

清理在每次保存时顺带做，而且**扫的是整个文件夹**：所以那些你很久没再编辑的笔记留下的旧版，也会在下次保存时一起过期清掉——不会越积越多。
快照失败（网络、权限）不影响保存：照样覆盖，只是提示里不会有“已留快照”。AI 用的 `feishu_replace_doc` 是**裸覆盖**、不留快照，需要留就先用 `feishu_append_text`。

### 定时清理（0.8.2）

只靠"保存时顺带扫"会有一个洞：**你不再编辑，旧版就永远留着**。所以现在多了一条定时线：

| 项 | 值 |
| :--- | :--- |
| 触发 | 宿主每 **30 分钟**问一次"到期没"；开机后 90 秒先跑一次 |
| 真正间隔 | `versionSweepHours`，默认 **6 小时**（0 = 关掉定时清） |
| 扫哪里 | `version-folders.json` 里记下过快照的文件夹（建快照时自动登记，最多 50 个）+ 设置的 `targetFolderToken` |
| 删什么 | 过期（> `backupRetentionDays`）和超额（> `backupVersions`）的 `原标题 · 旧版 <时间>` |
| 证据 | 每轮写一行到 `<DSH_HOME>/feishu/version-sweep.log`（保留最近 200 行）；最近一次时间存在 `version-sweep.json` |
| 失败 | 列表或删除失败只影响这一轮，下轮重试；不写飞书外的任何东西 |

**默认节奏（0.9 之前定稿）：`versionSweepHours` = 168（一周一次）**，`backupVersions` = 3，`backupRetentionDays` = 7。
即：每篇最多 3 份旧版，一周清一次，所以实际留存 7~14 天；定时器仍每 30 分钟问一次"到期没"，但不会真的去扫。

## 设置页（0.9.0）

DSH 的**设置**里多了一栏「飞书」，这些数字可以直接改，改完点保存立即生效（不用开新会话、不用找我）：

| 字段 | 默认 | 说明 |
| :--- | :--- | :--- |
| `cacheTtlMinutes` | 30 | 笔记缓存多久过期 |
| `backupVersions` | 3 | 覆盖前旧版最多留几份（0 = 不留） |
| `backupRetentionDays` | 7 | 旧版保留天数（0 = 只按份数） |
| `versionSweepHours` | 168 | 定时清理间隔（一周一次；0 = 不自动清） |
| `searchCount` | 20 | 搜索返回条数 |
| `requestIntervalMs` | 300 | 接口最小间隔 |

- 所有值都走宿主校验：越界会**夹到字段范围内**（填 9999 得到上限，而不是悄悄回默认），非法/未知键直接忽略；
- 表单**不碰密钥**：appSecret 只在宿主凭据服务里，界面上没有它的位置；
- 两个入口共用同一份 `<DSH_HOME>/feishu/settings.json`，所以工具、页签、定时清理看到的永远是同一组值。

## 侧栏：不再自动收（0.9.2）

之前页签会**按宽度猜**「DSH 左侧栏是否收起」，猜准的时候两边一起动，但窗口全屏/还原后基线失效，于是两边不同步——这是方法的硬伤：`layout` 只暴露 `toggleSidebar()` 这类**动作**，没有状态也没有订阅，插件无法真正知道侧栏现在是开还是关。

现在**去掉这层猜测**：笔记列表常驻、宽度由自身 flex 决定；要看更宽的正文就自己收 DSH 侧栏（页签会随之变宽）。副作用是零——不会再出现“我这边收了、DSH 那边没收”的情况。

## 侧栏：可收起，且与 DSH 联动（0.9.3）

两条机制一起用，因为 `layout` 只给动作、不给状态：

1. **页签头部的 `« / »` 按钮**：点它调 `layout.toggleSidebar()` —— 侧栏状态由 DSH 持有，所以**一次点击两边必然同步**，不存在“一个收了一个没收”。
2. **自校准宽度跟随**：把页签的两种宽度（列表开 / 列表合）学下来，并按 `window.innerWidth` 的变化**整体平移**区间——所以全屏、还原、拖窗口都不会再判反；只有见过两种状态（差 ≥60px）才接管，手动点击后 0.6 秒内不抢。

改法记录：0.9.2 曾把这段删成“列表常驻”，那是把需求缩水（已纠正，并写进使用者的常设指令：**有方法就做，不许缩水需求**）。

## 笔记索引（0.10.0）

飞书里的笔记会越来越多，全局搜索又慢又吵；所以插件维护一份**本地索引**，让"找某篇"变成一次文件读取：

| 文件 | 作用 |
| :--- | :--- |
| `<DSH_HOME>/feishu/index/feishu-index.json` | 机器可读：笔记本树 + 每篇笔记的 `id / title / notebookPath / type / updatedAt / keywords` + `generatedAt / dirty` |
| `<DSH_HOME>/feishu/index/INDEX.md` | 给 agent 的用法说明（怎么定位、各字段含义、何时重建、每个笔记本多少篇） |
| `<DSH_HOME>/feishu/index/RULES.md` | 写作与整理规则（命名、结构、覆盖/追加怎么选、密码不进笔记） |

- **索引是派生数据**：飞书永远是唯一真相，索引丢了/过期只要重建一次，不会丢内容；
- **会自动变旧**：面板保存、建文件夹、移动文档、覆盖正文都会把索引标 `dirty`，下次 `feishu_locate` 自动重建（或超过 30 分钟也重建）；
- **首战战果**：第一次重建就发现两对同名文档（迁移时分两次写成了两篇），已用 `feishu_merge_docs` 合并（2025 那份 34,432 + 22,634 → 57,073 字；2026 那份 28,921 + 24,360 → 53,288 字），索引复核 `重复 0`、35 篇。

### 文档视图（0.11.0）

索引不再照搬代码的目录树——**代码按目录找，文档按「什么时候 / 讲什么 / 在哪个本子」找**：

| 段 | 内容 |
| :--- | :--- |
| 二、最近变动 | 最多 15 篇，带更新时间的表（"我最近写了什么"） |
| 三、按笔记本 | 扁平列出；≥8 篇的笔记本列到「更新时间 + token」 |
| 四、主题 | 标题关键词倒排（关键词 → 篇数 → 例），一篇文档可落进多个主题 |
| 五、需要留意 | 同名 / 无标题 / 超长，只列出、不自动处理（由 agent 判断合并或拆分） |

`feishu_locate` 支持 facet：`notebook`（路径子串）、`sinceDays`（最近 N 天），可与 `q` 组合，也可以只给 facet（按时间倒序列出）。

## 本地 HTML 视图（0.12.0）

`feishu_reindex` 除了 JSON / INDEX.md / RULES.md，还会写一份**可以直接双击打开**的页面：

`<DSH_HOME>/feishu/index/index.html`

| 特性 | 说明 |
| :--- | :--- |
| 结构树 | 与飞书真实层级一致，`<details>` 折叠；父级显示「本级 N · 共 M」 |
| 点标题直达 | 每篇笔记链到 `https://<你的域>/docx/<token>`，新标签页打开飞书文档 |
| 页内搜索 | 顶部搜索框实时过滤（按 `/` 聚焦），命中自动展开所在目录，并显示「命中 x / y 篇」 |
| 最近变动 | 页面下方一张表：时间 / 标题 / 笔记本，同样可点 |
| 无外部依赖 | 单文件、离线可用；日夜配色随系统（`prefers-color-scheme`） |

域名从 API 解析出来的文档 URL 里取（`detectDomain`），取不到时页面照常显示，只是标题不可点、并明确标注有几篇没有链接。

## 有道云迁移 v4（0.18.0）——按内容重建，层级与原来一致

前两版（v2 按年度合并、v3 按原分类一层）都不满意：v2 太杂太扁平，v3 只有一层。v4 的做法：

| 步骤 | 做法 | 结果 |
| :--- | :--- | :--- |
| 读原文 | 从有道云本地库（`note_book` 目录表 + `note` 正文）导出 **408 篇 / 95.5 万字**，带真实目录路径 | 原树 285 个目录、最深 7 层 |
| 逐篇判断 | **6 个子智能体并行读全文**（不用任何标题匹配） | keep 290 / extract 16 / restructure 29 / **drop 73** |
| 重建结构 | 目标目录 2–5 层，**单目录上限约 12 篇**（实测最大 11 篇） | **121 个笔记本 / 335 篇** |
| 落库 | `feishu_import_apply` 分批建树 + 一篇一文档（幂等、可续跑） | 335 篇 0 失败 |
| 清理 | 旧结构 425 个对象（333 文档 + 92 文件夹）进回收站 | 索引复核：旧结构残留 0 |
| 本地 | `feishu_sync_local` 全量拉取 | 镜像 337 个 .md、页面内嵌全部正文 |

**drop 的 73 篇**都是有依据的（子智能体给出了逐条理由）：0 字空笔记、只有标题的抽卡提示词、只贴了 Nordic `ble.h` 全文的"大文件"、T8 接口文档的 3 个旧版本、逐字重复的副本、有道官方推广文案等。

**原文保底**：408 篇原始正文（含明文口令）另存于 `<DSH_HOME>/feishu/youdao-originals/`（1.59 MB），飞书正文里的口令一律改为「见本机原文备份」。

**踩到的坑（已修）**：索引重建默认只扫到第 4 层，而 v4 有 5 层，导致索引少收 120 篇——一度误以为清理删错了。现默认深度 **8**。

## 规则文件（任何会话动飞书前必读）

飞书文档"怎么管理"的规则**不在全局常设指令里**，在这个插件的规则文件里：

| 位置 | 作用 |
| :--- | :--- |
| [`plugins/feishu/RULES.md`](RULES.md) | **唯一规则来源**，随插件进版本库：分类来源、内容取舍、批量操作流程、命名、写入、索引/镜像、安全、交付口径 |
| `<DSH_HOME>/feishu/index/RULES.md` | 插件重建索引时**原文复制**（末尾加一行来源说明），供 agent 就地阅读 |
| 全局常设指令第 12 条 | **指针**：动飞书前先读 `plugins/feishu/RULES.md`（任何会话都能看到） |
| 仓库 `AGENTS.md`「动手前」第 4 条 | 同一个指针，落在工作区宪法里 |

三条硬规则（原文见 RULES.md）：

1. **分类只能来自**：使用者的原分类 / 使用者当场指示 / 读正文后经使用者确认的建议。
   **禁止用标题关键词或正则猜分类**（2026-11-06 我犯过：把 101 个原分类映射成 9 个领域，内容全落错）。
2. **批量改动必须先出计划表**（数量、结构、丢弃清单）给使用者过目，批准后才落库；先 dry-run。
3. **批量前先备份、操作幂等**：文件夹建一个就落盘 token，重跑不许产生副本（2026-11-06 曾因网络中断重跑多建 54 个同名文件夹）。
