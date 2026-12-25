# drafts — 把被藏起来的未发送草稿找回来

## 解决什么问题

DSH 的会话列表里，**空白会话**（还没发出过第一条消息的那种）只显示"当前那一个"。
切到别的会话之后，原来那一行就从列表里消失了——它没有被删除，只是被宿主隐藏
（宿主源码里的判据是 `session.blank && session.id !== current → false`）。

但**输入框里打的字没有丢**：宿主持久化在每个会话的浏览器 `localStorage`
键 `dsh.conversation.<sessionId>` 里（`draft` 字段，旧格式是字符串，
新格式是 `{ text, references }`）。切回那个会话时，宿主会自动把草稿填回输入框。

问题是**找不到入口**：列表里已经没有那一行了，除非你记得会话名，否则那几百字就等于丢了。

这个插件挂在**框架层的 `shell.overlay`** 上——框架右下角的一条浮层横条：

```text
                                          右下角浮层（任何相位都在）
                      ┌──────────────────────────────────────────────┐
                      │ 未发送的草稿 2 条      展开                  │
                      └──────────────────────────────────────────────┘
                      ┌──────────────────────────────────────────────┐
                      │ 给 alpha 的草稿……   alpha   打开  复制  删除 │
                      │ 给 beta 的草稿……    beta    打开  复制  删除 │
                      └──────────────────────────────────────────────┘
```

**为什么不在输入框下方**：宿主只在 `variant === "composer"` 时才渲染 `composer.dock`
（`@deepseek-ai/dsh-client-ui-conversation/lib/client.js:19165`），而**新建的空白会话处在 hero 相位**
（同文件 `:17541-17548`：`variant = hero ? "hero" : "composer"`）——"新建会话 → 打字 → 切走"这条最常见的
路径上，那条座位**根本不渲染**，所以第一版挂在那里时使用者什么也看不见。`shell.overlay` 是 root 作用域
（`@deepseek-ai/dsh-client-ui-layout/lib/client.js:643-646` 声明、`:313` 渲染），任何相位都在，切面板也不消失。

- 「打开」让宿主切回那个会话，草稿由宿主自己恢复（插件不碰输入框）。
- 「复制」把草稿全文写进剪贴板（不想切会话时也能把字捞出来）。
- 「删除」清掉这条草稿（**两段确认**；只清 `draft` 字段，`view` 等其它字段保留）。
- 最多列 5 条，超出的显示「+N 条」。
- 没有可恢复的草稿时**整块浮层不渲染**，完全不占用空间。

## 行为边界（读会话列表与草稿内容 + 一个用户显式动作）

| 做 | 不做 |
| :--- | :--- |
| 读 `localStorage` 里 `dsh.conversation.*` 的草稿 | **不写**别的 `localStorage` 键（唯一的写是「删除」清 `draft`） |
| 读会话列表（只读快照），只挑 `blank === true` 的会话 | **不改**宿主、不改会话日志、不改会话标题 |
| 通过 `uiWorkspace.openSession()` 打开会话；复制到剪贴板 | 不发送消息、不 steer、不碰别人的 DOM/样式 |
| **删除**（用户点两次确认）：只清该会话草稿的 `draft` 字段，保留 `view` 等其它字段 | 不删当前会话（它本来就不在列表里）、不删会话本身、不碰别的键 |

几条具体约定：

- **只读会话列表与草稿内容；唯一的写操作是用户点两次「删除」后清空该会话草稿的 `draft` 字段**——
  只有坏 JSON（解析不出来）才整键移除；删完立刻从列表消失，不等下一次扫描。
- **只列空白会话**：普通会话在侧栏里看得见，不需要这个横条；空白会话才是"被藏起来"的那类。
- **排除当前会话**：正在编辑的那份草稿就在眼前，再列一遍是噪音。浮层是 root 作用域、
  **props 里没有 `sessionId`**，所以当前会话从快照推：`byId[id].retainedBy.mainView > 0` 的那一个。
  推不出来时**不排除**当前会话（宁可多一条，也不藏掉你正在编辑的字）。
- 文案走客户端 locale（`zh` / `en`），颜色用 CSS 变量并带 fallback，深色主题下也能读。
- 定时器、`storage` 监听全部在 React 的 `useEffect` 清理里回收；`apply` 内部不抛异常——
  界面插件不许把整个应用带崩。

## 安装

一句话：把本目录以包 `dsh-plugin-drafts` 登记进 profile（`dependencies` 用 `link:` 或 `github:` + 进 `dsh.profile.bundles`），装好后**重启宿主**、再**刷新页面**，横条才会出现（客户端半边只在页面加载时读取一次）。

## 文件

| 文件 | 作用 |
| :--- | :--- |
| `package.json` | 包声明；`exports["./client"]` 与 `files` 是客户端半边的两个开关（缺一界面静默不出现） |
| `cordis.patch.yml` | 一行 `insert`：`id: drafts` |
| `index.js` | 宿主半边，空实现（渲染全在客户端） |
| `client.js` | 客户端半边：扫草稿 + `shell.overlay` 浮层（打开 / 复制 / 删除） |
| `test/drafts.test.mjs` | `node --test`：纯函数（解析/收集）+ 渲染、打开、复制、删除、副作用回收 |

## 测试

```powershell
node --test test/drafts.test.mjs
```

纯函数 `parseDraftText(raw)`、`collectDraftRows(storage, summaries, currentId)` 与
`clearDraft(storage, sessionId)` 在 `client.js` 的 `module.exports` 上导出，测试直接调用它们，不需要浏览器。

## 来源

本插件为原创实现，**未复制外部代码**。做法来自对宿主客户端 bundle 的读码：
`sessionVisible()`（`@deepseek-ai/dsh-client-ui-workspace`）、`effectiveBlank()`（`@deepseek-ai/dsh-api-session-controller`）、
`readConversationDraft()` / `CONVERSATION_STORE_KEY`（`@deepseek-ai/dsh-client-ui-conversation`）；
座位选 `shell.overlay` 的依据是同包的 `variant` 分支（`hero` / `composer`）与 `@deepseek-ai/dsh-client-ui-layout` 的 `shell.overlay` 声明。
