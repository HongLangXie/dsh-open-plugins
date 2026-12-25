# token-usage

**模型 token 消耗统计（只读）**：把会话日志里真实的 `assistant/message` 用量，按**渠道 / 模型**与**会话**汇总成
「请求数 / 输入 / 输出 / 缓存读 / 缓存写」。**只统计 token 数**——不算金额、不上传、不联网。

> 本文件是该插件目录的**索引**：只记录本目录有什么，外加来源声明。
> **数据层的事实依据（字段路径、两个大坑、实测耗时）见 `docs/DATA-SOURCES.md`**。

## 状态

宿主半边（`index.js` + `src/`）、客户端半边（`client.js`）、目录清单（`package.json` / `cordis.patch.yml`）、
本地化文案（`locale/`）、图标（`icon.svg`）与测试（`test/`）都已在仓库里。

**验证状态（如实记，2026-10-22 真机实跑）**：

| 检查 | 结果 |
| :--- | :--- |
| 装进 profile | ✓ `plugin_manager install_bundle` 返回 `application: "applied"`、`dsh-plugin-token-usage 0.2.1`；desktop profile 的 `package.json` 里有 `link:` 依赖与插件列表条目 |
| **宿主半边（真机）** | ✓ 安装后 `%DSH_HOME%\token-usage\index.json` 被生成（**1.97 MB**，mtime **2026-10-22 13:48:27**）→ **全量扫描 + 缓存落盘在真实宿主里成立** |
| **客户端半边（真机）** | ✓ `cordis_inspect_query`（client / `Slots` / `listSubTree`，root = `conversation.session.header.actions`）的 occupants 里有 `{"registrant":"Kb","id":"token-usage","order":12,"priority":0,"active":true}`；同一槽位还有宿主自带的 `agent-preset`(-10) / `subagent-catalog`(10) / `subagent-status`(11) / `job-list`(20) |
| 界面渲染 | **未目视确认** ✗ —— 浏览器控制扩展离线（`browser_info` → `[extension_offline]`）；内嵌 webview 载入 GUI 两次超时；GUI 是签名 cookie 鉴权，要启动时现生成的 `?token=`，宿主用户数据与日志里都没留下（2026-11-10 全盘找过）。准确表述：**注册已生效、渲染未目视确认** |
| `node --test test/*.test.mjs` | **43 条：43 过、0 失败** ✓（2026-11-10 实跑原文 `tests 43` / `pass 43` / `fail 0`；6 个测试文件） |
| `pnpm run check` | `token-usage — 通过` ✓ |

**仍然没做的一件事**：界面长什么样、日夜两种模式下对不对，**没有目视验证过**（浏览器扩展离线）。
上面那条"槽位 `active: true`"只证明**注册生效**，不证明样式与数字。
之所以特别强调"日夜两种模式"，是因为这个浮层里**有出现白底白字的可能**：它的底色与文字全走 `--dsw-alias-*`
主题 token（`bg-overlay` / `label-primary` / `border-l2` / `bg-layer-2` / `elevation-prominent`），token 只用真实存在的名字
（2026-11-10 修掉过一个不存在的 `--dsw-alias-bg-l2`），但**没在界面上看过实际效果**。
数据层的"实测"数字（扫描耗时、口径、坑）来自同一台机器真实日志上的跑测，逐条记在
`docs/DATA-SOURCES.md`。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。**`dsh.bundle.patch` 是它能不能生效的开关**；界面还需要 `exports["./client"]` 与 `dsh.client`，`client.js` 必须进 `files`；`./locale/*.json` 与 `./icon` 供插件页/设置页在**不激活插件**时读标题、说明与图标 |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行，`id: token-usage` = 目录名） |
| `index.js` | 宿主半边入口：读缓存 → 后台全量重扫 → 提供 **typert 远程服务** `tokenUsage`（`summary` / `refresh`）；另导出 `normalizeConfig` / `resolveDshHome` / `panelInvocations` / `bindPanelService` 给测试用 |
| `client.js` | **客户端半边（已在位）**：注册进 `conversation.session.header.actions`（`id: token-usage`、`order: 12`），即会话头部那一行的**一枚 chip**（点开是「本会话 / 全部历史」浮层）。惰性 CJS 工厂，只 `require('react')` 与 `require('react-dom')`（后者**仅**用于 `createPortal`：浮层必须挂到 `document.body`，见下面「浮层为什么必须 portal」）；用 `ctx.remote.$mount()` 挂上宿主半边后调 `scope.remote.tokenUsage` |
| `src/collector.js` | 逐帧解 zstd（**一份日志是多帧首尾相接，不是一帧**）→ 抽 `assistant/message.data.usage` → 跨会话按 `data.message.id` 去重 |
| `src/cache.js` | `<DSH_HOME>/token-usage/index.json` 的读写：按 `{size, mtimeMs}` 增量复用、原子写（`.tmp` → `rename`）、坏缓存当"没有缓存"重扫 |
| `src/summary.js` | 聚合与**契约结构的唯一组装处**（`buildSummary()`）：保留期裁剪、子智能体过滤、全局去重、按 `provider / model` 分组 |
| `locale/zh.json` `locale/en.json` | 文案：`meta.title` / `meta.description`（插件页与设置页读它）与界面键组 `tokenUsage` |
| `icon.svg` | 原创图标（24×24，`currentColor` 描边的柱状图意象），供插件页/设置页显示 |
| `docs/DATA-SOURCES.md` | **数据层的事实依据**（不是设计文档）：精确字段路径、多帧 zstd 的坑、seeded/fork 的跨会话重复、实测耗时与缓存策略、口径表、没搞清的地方 |
| `test/` | `collector.test.mjs` / `summary.test.mjs` / `cache.test.mjs` / `panel-contract.test.mjs` / `client.test.mjs` / `range-selector.test.mjs`（全部用临时目录造假日志与**假 React 树**，不读真实 `<DSH_HOME>`、不起真宿主、不开浏览器；`client.test.mjs` 第 8 节专门钉死"浮层必须 portal 到 `document.body`"） |
| `README.md` | 本文件 |

## 界面在哪

**会话头部那一行，不是设置页**：槽位 `conversation.session.header.actions`，`id: token-usage`，`order: 12`
——紧跟宿主自带的 `subagent-catalog`（order 10）之后、`job-list`（order 20）之前，
**只追加一枚 chip，不遮蔽宿主那枚**。

真机证据（`cordis_inspect_query` 的 occupants）：`{"registrant":"Kb","id":"token-usage","order":12,"priority":0,"active":true}`，
同槽位的宿主自带项是 `agent-preset`(-10) / `subagent-catalog`(10) / `subagent-status`(11) / `job-list`(20)。
**注意**：这只是"注册生效"的证据，**不是"界面好看/数字对"的证据**（见上面「验证状态」）。

- **chip**：会话头部多出一枚「Token 消耗」，`title` 里带逐模型明细（悬停可见）。
- **点一下展开浮层**：上半「本会话」、下半「全部历史」，按模型列 `请求 / 输入 / 输出 / 缓存读`。
- **浮层顶部 7 档区间选择器**：近90天 / 上月 / 本月 / 近30天 / 近7天 / 今天 / 昨天
  （默认近90天，只影响「全部历史」那一节，本会话不受影响）。
- **底部**：「更新于 {{time}}」+「刷新」按钮（对应远程方法 `refresh()`）。
- **降级**：宿主半边没就绪 / 拿不到数据 → 走降级路径（`$mount` 失败只记一句，不空白、不弹错误条）；
  没有数据时显示「暂无数据」，读数据时显示「加载中…」。
- **自动刷新**：每 **60 秒**一次，页面隐藏时跳过。

## 浮层为什么必须 portal（2026-11-10 真机 bug）

使用者反馈：点开 chip 后**只看得到一条灰色细线**。结论：**不是 z-index 不够**，是挂载位置不对。

| 事实 | 证据 |
| :--- | :--- |
| 宿主明文要求这个槽位的浮层必须 portal | `conversation.session.header.actions` 的槽位说明原文：**"overflow is clipped and faded before the utilities, so overlays must portal"**（`cordis_inspect_query` 的 client/`Slots`/`listSubTree` 读出来的 catalog） |
| 裁剪它的不是槽位自己的 div | `div.headerActions` 只有 `display:flex; align-items:center; gap:8`，不裁 |
| 真正裁的是祖先 `.titleCluster` | `overflow:clip` + `mask-image: linear-gradient(...)`（右端渐隐） |
| `position:fixed` 也救不回来 | 祖先 `.titleRow` 带 `container-type: inline-size`（等价 `contain:layout`）→ 它会成为 `fixed` 后代的**包含块**，浮层依旧落在裁剪范围内 |
| 一条灰线的来源 | 被裁到只剩 `border: 0.5px solid var(--dsw-alias-border-l2)` 的顶边 |
| 官方插件同槽位怎么做 | 宿主自带的 `jobs`（本槽位 order 20）与 `subagent` 都在同一槽位里 `createPortal(..., document.body)` |

所以 `client.js` 现在：`require('react-dom')` → `createPortal(panelNode, document.body)`，且
**「点外面关闭」同时判 `rootRef` 与 `panelRef`**（portal 之后浮层已不在 chip 的 DOM 子树里，
不补这条就会"一点浮层内部就把自己关掉"）。`zIndex` 取 **500**（同档：
正文之上、DSH 自己的弹窗（1000）之下）。

**回归防线**：`test/client.test.mjs` 第 8 节断言"展开时恰好一个 portal、容器是 `document.body`、浮层不再是 chip 的直接子节点、
`zIndex === 500`、点浮层内部不关、点外面才关"。旧测试只数节点，**对 `props.style` 的断言数量是 0**，所以这个 bug 能一路绿到真机。

## 数据从哪来

两处，**都只读，都不出本机**：

| 来源 | 说明 |
| :--- | :--- |
| `%DSH_HOME%\sessions\<工作区桶>\<会话目录>\session.v4.jsonl.zstd` | **唯一的原始数据**。它是 **zstd 压缩**（文件名没有 `.jsonl` 后缀），而且是**多帧首尾相接**（最大那个文件 1 557 帧，整份 `zstdDecompressSync` 只解得出第一帧）→ 逐帧切分再逐帧解压。只认 `assistant/message` 事件的 `data.usage`；模型名取 `data.message.source.model`、渠道取 `data.message.source.provider` |
| `%DSH_HOME%\token-usage\index.json` | **缓存**。按 `{size, mtimeMs}` 判断日志变没变，没变就复用上次解析结果（实测第二遍 **98 ms** vs 全量 **4.9 s**）；原子写，读不了/版本不符就当作没有缓存重扫 |

**保留期**：`retentionMonths` **默认 3 个月**（可配 **1~3**），窗口 = `now - months × 30 天`，按记录自己的时间过滤，
缓存写入时顺手裁剪。⚠️ 一句实话：本机带用量的历史只回溯到 **2026-10-19T07:53:33Z**（更早的会话已被宿主回收），
所以「保留 3 个月」的意思是「**以后能留三个月**」，**不是**「现在真有三个月数据」——真正的最早时间读 `global.since`。

## 契约（界面与工具共用那一份）

出口是一个 **typert 远程服务**（不是 HTTP 路由）：`namespace: tokenUsage`，方法 `summary(sessionId, range)` 与 `refresh()`。
宿主方法**返回裸值**、失败 `throw` 一个带 `code` 的 `Error`，**信封 `{ok, value}` / `{ok, error}` 由网关加**
（自己再包一层会让客户端剥错层、页面全空——真机踩过）。

```jsonc
{
  "generatedAt": "2026-10-22T05:39:06.523Z",
  "stale": false,                       // 这份数字比 refreshSeconds 旧（或单会话那次没在预算内读出来）
  "range": { "key": "7d", "label": "近7天", "start": "…", "end": "…" },   // 只作用于 global（「全部历史」）
  "session": {                          // 不传 sessionId 时为 null
    "sessionId": "session-…",
    "requests": 0,
    "total": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "total": 0 },
    "models": [{ "model": "provider / model", "requests": 0, "input": 0, "output": 0,
                 "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "total": 0,
                 "firstAt": null, "lastAt": null }],
    "since": null, "until": null
  },
  "global": { "since": null, "until": null, "sessions": 0, "requests": 0, "total": { /* 同上 */ },
              "models": [ /* 同上，按 total 降序 */ ] },
  "notes": { "retentionMonths": 3, "includeSubagentSessions": true, "coverageHint": "…",
             "grouping": "provider / model", "totals": "total = input + output + cacheRead（不采用 usage.totalTokens）" },
  "diagnostics": { "refreshing": false, "lastRefresh": {…}, "cacheFile": "…", "cacheBytes": 0,
                   "cacheProblem": null, "scan": {…}, "config": {…} }
}
```

**口径（定死，别改）**：`input` = `inputTokens`（**未命中缓存**的输入）；`output` = `outputTokens`（**含** reasoning，
它是子集，不再相加）；`cacheRead` = `cacheReadTokens`；`cacheWrite` = **恒为 0**；`total` = **自算** `input + output + cacheRead`
（不用 `usage.totalTokens`：它是可选字段，且有记录根本没给）。分组键 = `provider + " / " + model`。

**区间（`range`，只作用于 `global`）**：7 档键 `90d` / `lastMonth` / `thisMonth` / `30d` / `7d` / `today` / `yesterday`，
默认 `90d`。窗口按**宿主本地自然日**切分（`thisMonth` / `lastMonth` 是本地日历月，`today` / `yesterday` 是本地那一整天），
区间**半开 `start, end)`**；**非法键回落 `90d`**。`session` 那半不受 `range` 影响。

**配置**：`retentionMonths`（默认 3，1~3）、`refreshSeconds`（默认 120，10~86400）、`includeSubagentSessions`（默认 `true`）。
默认值都写在插件里（`normalizeConfig()`），profile 只写差异。

## 隐私

- **只统计 token 数**：从日志里抽出来并落盘的**只有**用量记录
  `{at, provider, model, input, output, cacheRead, cacheWrite, reasoning, messageId}` 加上文件元信息
  `{size, mtimeMs, sessionId, createdAt, depth}`（`src/cache.js` 的 `FIELDS` 常量就是全部字段）。**对话正文一个字节都不落盘**。
- **不上传、不联网**：插件里没有任何网络调用、没有遥测。唯一的两个 I/O 目标是**读** `<DSH_HOME>\sessions\**`
  与**读写** `<DSH_HOME>\token-usage\index.json`。
- **不算金额**：价格会变，写死就是假话；所以契约里**没有"钱"这一栏**。

## 已知边界（如实记，不糊）

1. **历史只能覆盖本机的会话日志**：被宿主回收掉的会话、以及本插件装上之前就丢掉的日志，**永远统计不到**。
   所以全局数字是「**现存日志的**用量」，不是「历史总账」。
2. **不同 provider 的 `usage` 字段可能缺计数**：`cacheWriteTokens` 在本机**全库不存在这个字段**，
   所以 `cacheWrite` 一律记 **0**（契约保留这一栏，哪天某个 provider 开始给，`parseSessionText` 会自动读到——但**现在无法验证**这条路径）。
   `totalTokens` 是可选字段（实测 15 270 条里 12 条没有），所以总数自算。`interrupted: true` 的那一步**没有 usage**，跳过、不估算。
3. **跨会话会重复，必须去重**：seeded / forked 会话把父会话事件**复制**进自己的日志（实测 316 条 / +2.1%），
   所以**全局聚合按 `data.message.id` 去重**；没有 `messageId` 的记录不参与去重（宁可多算，也不悄悄丢）。
4. **子智能体会话默认计入全局**：按日志头部的 `delegationDepth > 0` 判定，`includeSubagentSessions: false` 时排除。
5. **只有 `assistant/message` 带 usage**：全量 15 476 条用量记录**全部**来自这种事件，其它事件类型（`request/header`、
   `turn/end`、`llm/retry` …）一条都没有 → 既不会双重计数，也**不能**从它们那里补数字。
6. **单会话快速路径是"整份解析 + 缓存"，不是增量 tail**：zstd 没有「从第 N 字节继续解」的公开 API，
   所以当前会话走「只读它自己那个目录（实测 249 ms）+ `refreshSeconds` 缓存 + 0.9 秒预算（超时就用旧数据）」。
   更大的会话（>20 MB）会变慢。
7. **请求永不阻塞、扫描失败不冒泡**：第一个请求先给上一次快照（`stale: true`），重扫在后台做；
   任何扫描失败只记一条 warn 并保留旧快照，**不抛到宿主**。

## 怎么用

```powershell
node --test test/*.test.mjs     # 6 个测试文件，43 条全过
pnpm run check                                      # 静态校验（含文档链接）
```

装进 DSH 后：**会话头部**那一行多出一枚「Token 消耗」chip，
**点一下展开浮层**看本会话与全部历史；「刷新」按钮强制重扫一次（对应远程方法 `refresh()`）。

## 来源

本插件为**原创实现，未复制任何外部代码**。

数据层的两个关键做法都是在本机真实日志上试出来的，不是抄来的（逐条记在 [`docs/DATA-SOURCES.md`）：
多帧 zstd 必须**逐帧切分**（先扫帧魔数 `28 B5 2F FD` 拿候选边界，只有解压成功的候选才算新边界），
以及跨会话必须按 `data.message.id` 去重。宿主字段路径来自本机日志的实测，未取自第三方仓库。