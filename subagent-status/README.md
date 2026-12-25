# subagent-status

**子智能体状态（只读）**：把每个子智能体分成五态——运行中 / 空闲 / 已完成 / 失联 / 未知——
并把**状态变化**记进自己的一份台账，重启后照样能查。**只区分、只记录，什么都不删、什么都不改。**

**界面上只有两枚 chip，没有设置页**：消息尾行一枚、对话「进行中」那一行一枚，都是
`运行 2 · 空闲 1 · 完成 14 · 失联 2` 这种一行短计数（0 项不显示；总数 0、子会话、拿不到数据时整枚不渲染）。
要看**明细**（哪个子智能体、为什么这么判、台账最近的变化），让助手跑两个只读工具
`subagent_status_list` / `subagent_status_ledger`。

> 本文件是该插件目录的**索引**：只记录本目录有什么，外加来源声明。

## 状态

**判定 + 台账 + 两个只读工具 + 两枚 chip 都在仓库里**，
`node --test test/*.test.mjs` → **78 条全过**
（`classify` 11 / `cache` 26 / `ledger` 11 / `panel` 11 / `client` 15 / `note` 4）。

**2026-11-19 修**：新会话的「进行中」那行会显示**别的会话**的计数（新会话先空着，切走再切回来就冒出来）。
根因是它用 `currentSession` / `lastCountsSession` 两个模块级变量判归属，而「当前会话」只在会话头部 chip
渲染时被顺手赋值——新会话没有助手消息，那枚 chip 不渲染，变量就停在上一个会话上。现在按会话 id 存有界计数表，
归属由宿主会话表的 `retainedBy.mainView` 给出（判不出来就不画），并给新会话补了一枚只记不画的会话探针。

**设置页已在 2026-11-19 移除**（使用者判定：那一页没有操作入口，本质是一张状态报表，放在「设置」里位置不对）。
随它一起删掉的是只给它用的宿主远程方法 `status`（整库快照）与 `ledger`（台账分页）；
`summary`（单会话摘要）与诊断用的 `note` 保留，两枚 chip 靠它们取数。

一处**如实说明的缺口**（在代码侧，不在文档侧）：`src/tools.js`（两个只读工具）
**没有专门的测试文件**——摘要、`state` 过滤、`limit` 截断只有代码守着。

它**不是**上一版 `subagent-cleanup`（会重写会话日志删"幽灵"条目，已被使用者否决并整体删除）——
新方案只区分、只记录，**不删除任何东西**：失联的条目只显示，一个字节都不动。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。**`dsh.bundle.patch` 是它能不能生效的开关**；客户端半边还需要 `exports["./client"]` 与 `dsh.client`，而 `client.js` 必须进 `files` |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行，`id` 与目录名一致） |
| `index.js` | 宿主半边入口：注册两个工具 + 头部 chip 的 `summary` / `note` 依赖，**启动时做一次**"快照 + 记录状态变化"（整段包在 `try/catch` 里） |
| `client.js` | **客户端半边**：登记会话头部一枚 chip（`conversation.chat.assistant-actions`）、一枚只记不画的会话探针（`conversation.session.header.actions`，渲染 `null`）；另用 CSS `::after` 给「进行中」那行补同一串计数（按会话 id 存的有界小表取数）。惰性 CJS 工厂，只 `require('react')` |
| `src/home.js` | 解析 `$DSH_HOME`（自己一份，插件之间不许互相依赖） |
| `src/classify.js` | **五态判定（纯函数）**：喂 `{ agentExists, agentStatus, dirExists }` 就能测，不碰文件系统、不碰宿主 |
| `src/cache.js` | 读投影缓存里的 `subagentCatalog` + 扫**会话目录名**（只读、一律不抛、有界：200 个会话 / 单文件 8 MiB） |
| `src/ledger.js` | **台账**：只在状态变化时追加、环形 500 条、坏行跳过、原子写（`.tmp` → `rename`） |
| `src/tools.js` | 两个只读工具 `subagent_status_list` / `subagent_status_ledger`；`buildSnapshot()` 是工具与启动记账共用的那一份快照 |
| `src/panel.js` | **chip 的宿主半边**：只暴露 `summary`（只读单个会话）与 `note`（诊断日志）两个只读方法；**手写服务要用 `bindPanelService()` 补 `typertRemote` 绑定**，否则网关每次回 `gateway/binding-invalid` |
| `test/` | 6 个测试文件、**78 条**（`classify` 11 / `cache` 26 / `ledger` 11 / `panel` 11 / `client` 15 / `note` 4）。`cache` / `ledger` 用 `mkdtemp` 造"假 HOME"写假投影缓存与假台账；`classify` 是纯函数；`panel` 喂假摘要与假依赖，只读一次 `client.js` 源码做跨文件契约比对——**没有一次读真实 `<DSH_HOME>`、不起真宿主**；`client.test.mjs` 用"假 React 树"把头部 chip 真渲染出来（没有浏览器） |
| `README.md` | 本文件 |

## 两枚 chip 在哪

| 位置 | 槽位 / 做法 | id · order |
| :--- | :--- | :--- |
| 消息尾行（每条助手消息右下角，时间之后） | `conversation.chat.assistant-actions`，**另插一枚**，不替换宿主的 `subagent-catalog` | `id: subagent-status`、`order: 20`（排在 `message-feedback` 之后），再用 `flex order: 9999` 视觉上排到最后 |
| 「进行中」那一行（`深度求索中，用时 …`） | 那一行**没有槽位**，只能给"用时"所在容器打 `data-subagent-status` 属性，再用 CSS `::after` 画出来（插节点会被宿主每秒重建冲掉） | `data-subagent-status` |
| 会话工具行（**探针**，渲染 `null`、不占版面） | `conversation.session.header.actions`：新会话没有助手消息时它照样渲染，给「进行中」那行一个归属兜底 | `id: subagent-status-session`、`order: 13` |

- **归属（「进行中」那行画谁的数）**：由宿主会话表里 `retainedBy.mainView > 0` 的那一行决定
  （按宿主"人正在看的会话"判据）；同时挂着多个 mainView 会话（并排）→ **什么都不画**；
  拿不到 `sessions` 服务 → 退回会话探针最后渲染的会话 id。**判不出来就不画，绝不画别的会话的数字。**

- **文案**：`🔵 运行 2 · ⚪ 空闲 1 · 🟢 完成 14 · 🔴 失联 2`；某项为 **0** 不显示；
  `counts.total` 为 0、**子会话**、拿不到数据、或 `summary` 的 `value.ok` 不为 `true`（整条信封失败也算）→ **整枚不渲染**（头部不放错误条）。
- **数据**：宿主只读 RPC `summary({ sessionId })`（五态 `counts` + `total`；只读一个会话的投影缓存、扫会话目录名、查 agents 状态，
  中位 **~3–4 ms**）。判据与两个工具一致。
- **生效**：这是客户端半边，改完**刷新页面**；宿主半边的 `summary` 若有改动还要重启 DSH。

## 怎么用

```powershell
node --test test/*.test.mjs            # 78 条
node --test test/classify.test.mjs     # 只跑五态判定
node --test test/cache.test.mjs        # 只跑投影缓存/目录扫描
node --test test/ledger.test.mjs       # 只跑台账
node --test test/panel.test.mjs        # 只跑 chip 的宿主半边
node --test test/client.test.mjs       # 只跑 chip 的客户端半边
node --test test/note.test.mjs         # 只跑诊断日志
pnpm run check                                                 # 静态校验（含文档链接）
```

装进 DSH 后：

- 让助手跑 `subagent_status_list`（可传 `state: running` 只看一态）——返回按会话分组的清单；
- 跑 `subagent_status_ledger`（`limit` 默认 20、上限 500）——返回台账里最近的**状态变化**；
- 看**会话头部**与**「进行中」那一行**——两枚 chip 直接把当前会话的子智能体按五态拆开。

## 数据目录

| 路径 | 是什么 |
| :--- | :--- |
| `<DSH_HOME>/subagent-status/ledger.jsonl` | **本插件唯一的写盘产物**：一行一条状态变化 `{at, sessionId, childId, label, mode, state, prevState, why}`，环形上限 500 条 |
| `<DSH_HOME>/subagent-status/client.log` | 只用于诊断：客户端每次取 `summary` 记一行（有界 200 行），排查"chip 到底有没有在取数" |

读取（**只读**）的两个数据源：`<DSH_HOME>/storages/session_projcache/sessions/*.json`
里的 `subagentCatalog`，以及 `<DSH_HOME>/sessions/<工作区桶>/<会话id>/` 的**目录名**。

## 注意

- **只读到底**：只读投影缓存里的 `subagentCatalog` 与会话目录的**名字**；不读会话日志正文、不解 zstd、
  不碰 `<DSH_HOME>/sessions/**` 的文件内容；不写对话事件、不 steer。
- **不删、不改**：失联（子会话目录已没了）的条目**只显示**——这是与旧 `subagent-cleanup` 的分界。
- **有界**：一次最多扫 **200 个**会话文件（最近改过的先看）、单文件 **8 MiB** 上限、台账 **500** 条。
- **没有后台定时**：只有宿主启动那一次"快照 + 记录变化"；两个工具与两枚 chip **都只读、都不写台账**。
- **读不到就放行**：坏 JSON / 读不动的目录只记进 `problems`，**不抛**；台账坏行跳过、文件不存在就是空台账。
- **不猜**：拿不到 `agents` 服务、读不到 `status`、连会话目录都读不到 → 一律 `unknown` 并写清理由，
  **绝不**顺手判成"运行中"或"失联"（后者会凭空报出一批失联，最容易被误当真）。
- **别当历史库**：台账只留最近 500 条变化，而且**只在启动时记**；要看此刻的最新状态用 `subagent_status_list`。
- **为什么没有设置页**（2026-11-19 决定）：那一页只有「刷新」「显示更多」两个按钮，没有任何配置项，
  本质是一张状态报表——放在「设置」里位置不对。明细由工具给出，一眼可见的计数由 chip 给出。
- 新增目录或文件要同步加进 `package.json` 的 `files`；**客户端半边的新文件还必须进 `exports["./client"]`**，
  否则界面静默不加载。

## 来源

本插件为原创实现。**未复制任何外部代码。**

它是旧插件 `subagent-cleanup` 的**只读替代**：那一个要重写会话日志才能删掉"幽灵"子智能体条目
（宿主读取路径要求事件 `seq` 稠密，删行必须连带重编号），使用者判定"不要删任何东西"，
原来的清理做法已删除，本插件只区分与记录。

面板半边走宿主 `typert` 远程服务 + 客户端槽位，未引入任何新机制。
踏过的坑与修法
那一个是新会话里也会渲染的**会话工具行**，本插件只在那儿挂一枚渲染 `null` 的探针，用来给「进行中」那行判归属），
第一帧用会话投影同步出数、按会话 id 严格绑定、去抖 800 ms。
