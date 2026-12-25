# yuque

> ⛔ **已作废（2026-10-30，使用者确认"被飞书替代"）**：语雀的**令牌要会员**（2026-10-23 因此决定改用其他平台），
> 随后落地的 `plugins/feishu` 接管了文档需求。**代码保留供参考，不再启用、不装进任何 profile、不出现在 DSH。**
> 现状：已从 profile 的 `dsh.profile.bundles` 摘除（不再加载）；宿主拒绝 `remove_bundle`（`bundle-in-use`），
> 依赖仍留在 `package.json`——重启后再调一次 `remove_bundle` 可彻底卸。恢复：`install_bundle dsh-plugin-yuque`。

语雀：令牌认证，读知识库/文档、新建更新删除、搜索

## 它是什么

把**语雀**接进 DSH：列知识库、列文档、读一篇文档的 Markdown 正文、新建 / 更新 / 删除文档、搜索。
另外在**主界面**（与「对话」「Git」同级）提供一个笔记页签。

认证用**个人访问令牌**（语雀网页 → 设置 → 令牌），走官方 OpenAPI v2：

- 不需要 cookie、不需要浏览器、**不占设备数**（这是它取代上一个 cookie 型笔记工具的原因）；
- 令牌**只**存进宿主凭据服务（键 `yuque/token`），不进设置文件、不进日志、不进返回值。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `index.js` | 宿主半边入口：12 个工具 + 笔记页签的远程服务（`name` / `inject` / `apply`） |
| `src/settings.js` | `<DSH_HOME>/yuque/settings.json` 的读写、令牌的存取（凭据服务）、各项上下限 |
| `src/http.js` | 唯一发 HTTP 的地方：`X-Auth-Token`、超时、拒绝重定向、401/403/404/422/429 的错误映射 |
| `src/api.js` | 语雀端点封装 + 串行调度（请求之间 ≥300ms）+ 服务端/本地两种搜索 |
| `src/runtime.js` | 把「设置 + 令牌 + API」装配成一次工具调用要的东西 |
| `src/tooling.js` | 共用小工具：可空字段的 schema、错误包装、两道写入门 |
| `src/tools-token.js` | `yuque_token_set` / `yuque_token_status` / `yuque_whoami` |
| `src/tools.js` | `yuque_repos` / `yuque_docs` / `yuque_doc_get` / `yuque_search` / `yuque_configure` |
| `src/tools-write.js` | `yuque_doc_create` / `yuque_doc_update` / `yuque_doc_delete`（两道门） |
| `src/tools-import.js` | `yuque_import_dir`：本地 Markdown 目录树批量导入（有界 / 可续跑 / 台账） |
| `src/panel-service.js` | 笔记页签的宿主侧服务（typert remote `yuque`），6 个方法 |
| `src/redact.js` | 统一脱敏：`X-Auth-Token`、令牌参数、精确值抹除 |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行） |
| `test/` | 全部离线测试（`fetch` 注入替身、`__ModuleLoader__` + 假 React，不联网） |
| `client.js` | 客户端半边：主界面「语雀」页签（笔记界面）。只 `require('react')`，不打包、不引依赖 |

## 12 个工具

| 工具 | 说明 |
| :--- | :--- |
| `yuque_token_set` | 存令牌进凭据服务。先用 `GET /user` 验，验不过不保存；需 `confirm: true` |
| `yuque_token_status` | 只报「已配置」布尔 + 探活结果（login/name），**绝不回令牌** |
| `yuque_whoami` | `GET /user` |
| `yuque_repos` | 列知识库（返回后续要用的 `namespace`），`q` 本地过滤 |
| `yuque_docs` | 列某知识库的文档，`q` 按标题/slug 过滤 |
| `yuque_doc_get` | 读正文（Markdown），按 `maxChars` 截断并如实标 `truncated` |
| `yuque_doc_create` | 新建（固定 `format: 'markdown'`）**写**：`readOnly=false` + `confirm: true` |
| `yuque_doc_update` | 只更新传了的字段 **写**：同上 |
| `yuque_doc_delete` | 删除一篇（语雀侧不可撤销）**写**：同上 |
| `yuque_search` | 优先 `/search`；404/403 时降级为本地过滤并返回 `mode: 'local'` |
| `yuque_configure` | 改非秘密设置（`defaultNamespace` / 超时 / 间隔 / `readOnly` / `maxReadChars`） |
| `yuque_import_dir` | 把本地 Markdown 目录树**批量导入**知识库：默认 dry run（0 请求），真上传要 `apply: true`；`limit` 有界（25/批，上限 100），台账可续跑（`resume`） |

默认 **只读**：三个写工具在 `readOnly` 打开时一律拒绝，且拒绝发生在**发请求之前**。

`yuque_import_dir` 不走 `readOnly` 门（它是人显式触发的批量动作，`apply: true` 就是确认），
但**必须**显式 `apply` 才会发请求；`dir` 不许指向 `%APPDATA%\ynote-desktop`（有道云客户端源库）。

## 笔记页签

就是这个插件在**主界面**加的那个「语雀」：和「对话」「轨迹」「Git」同一条横条，
点进去是**个人记笔记**的界面（不是设置页）。

- 槽位：`conversation.view`（`kind:'list'`，`scope:'session'`），
  `id: 'yuque'`、`order: 30`（排在 Git 右边）、`label` 是 thunk（跟着语言刷新）。
- **空白会话看不到页签**：宿主在 `hideChrome = blank` 时整条横条不渲染，这是宿主行为，不是插件的问题。
- 界面四块：未配令牌时整页是「连接语雀」卡片（令牌密码框 + 保存并验证）；
  配好之后左侧是知识库下拉 + 搜索 + 文档列表 + 新建，右侧是标题 + 正文（等宽、可拉伸）+ 保存/删除，
  顶部一行 `登录名 · 当前知识库 · N 篇` 加刷新。失败只在状态行下面显示一行红字，不抛进渲染。
- 连接卡上有**「打开语雀令牌页 ↗」**按钮，新标签打开 `https://www.yuque.com/settings/tokens`；
  同一地址以浅灰等宽小字明文写在卡里（按钮被拦时手动复制）。
  未登录访问该地址会 302 到登录页并带上 `goto`，**登录后自动回到令牌页**，复制后粘回即可。
- 删除要两次确认；切换文档/知识库前若有未保存修改会 `window.confirm`；新建成功后自动转为「保存」（下次是更新）。
- **零参规则**：`status` 无参数，必须零实参调用；每个参数的 codec 都带 `create()`
  （漏了会报 `result strict codec has no create() factory`，表现是"页面在、按钮死"）。

## 页签的 6 个远程方法

`status` / `listDocs` / `getDoc` / `saveDoc` / `deleteDoc` / `setToken`——宿主侧契约见
`src/panel-service.js` 头部注释与 `test/contract.test.mjs` 里那张内置表；
客户端描述符必须与 `index.js#panelInvocations()` **逐字段一致**，由
`test/panel-contract.test.mjs` 直接拿 `$mount` 收到的对象比对。

## 装进 DSH 并验证

**插件不生效时，先核对"装上了 / 在 bundles 里 / patch 有 insert"这三条，再怀疑代码。**

装好后：`yuque_token_status` 说「未配置」→ 点页签上的「打开语雀令牌页」拿到令牌（或自己走语雀设置）→
用 `yuque_token_set` 存一次令牌 → `yuque_repos` 应该能列出你的知识库。

## 注意

- **令牌只有三个去处**：页面/参数 → 凭据服务 → 请求头 `X-Auth-Token`。别把它写进设置文件或日志。
- 语雀没有公开精确的频率阈值，所以本插件**串行 + 至少 300ms 间隔**（`requestIntervalMs` 可调，但地板是 300）。
- `namespace` 形如 `login/repo-name`：所有文档操作都靠它，先用 `yuque_repos` 拿准确的。
- 新增了目录或文件，要同步加进 `package.json` 的 `files`。

## 来源

本插件为原创实现，未复制外部代码。协议依据语雀官方 OpenAPI v2（`https://www.yuque.com/api/v2`），
