# web-toggle

输入框工具行左侧一个 **「联网」开关**：按会话把 `web_search` 与 `web_fetch` 从模型视图里隐藏（或放回），
**点一下立刻生效**，不需要重启、不需要改 profile。


## 为什么需要它

宿主只把"能不能联网"放在**工具层**：要么 profile 里给 `@deepseek-ai/dsh-tool-web` 配 `search: false`（全局、要重启），
要么换搜索后端。**没有会话级的开关**，也没有输入栏按钮——官方 APP 的联网开关是"每轮请求参数"，模型不同，所以那边天然有。

本插件用宿主给的正式口子补上：`ctx.tools.restrict({ deny: [...] })` 在 **agent 作用域**里调用会把工具从
模型视图里隐藏，返回的 disposer 又能随时解除；`agent/created` 让新会话自动按账本装；`connection.fetch`
一条路由给按钮读写。再配一道 `tools.guard()` 兜底：已经解析好的旧 toolSet 里若还有 `web_search`，调用点会被拒，
理由对模型可见。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明（宿主 + 客户端两个入口；`dsh.client.platform` 必须是 `web`） |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行） |
| `index.js` | 宿主半边：账本、按 agent 装/卸限制、`web_toggle_status` / `web_toggle_set` 两个工具、卸载清理 |
| `src/state.js` | 每会话布尔账本 + 原子落盘（`<DSH_HOME>/web-toggle/state.json`） |
| `src/restrict.js` | 装/卸限制与 guard；`syncAgents` 把活着的会话对齐到账本 |
| `src/routes.js` | `GET/POST /api/web-toggle`（客户端按钮的通道） |
| `client.js` | 输入框左侧那个按钮（`conversation.input.left`，会话作用域） |
| `test/` | 13 条离线单测（账本、落盘、restrict/guard、多会话对齐） |

## 用法

- 点按钮：开 ↔ 关，立刻生效；状态按会话记，落盘后重启仍然记得。
- 没有界面时（CLI、排障）：用工具 `web_toggle_set`（只作用于**当前会话**）。
- 查状态：`web_toggle_status`。

## 配置（都可省）

| 字段 | 默认值 | 含义 |
| :--- | :--- | :--- |
| `defaultEnabled` | `true` | 新会话默认允不允许联网；默认开 = 不改变宿主原有行为 |
| `persist` | `true` | 是否把每会话状态落盘到 `<DSH_HOME>/web-toggle/state.json` |

## 两个真机踩出来的坑（2026-11-18）

1. **`ctx.get('connection')` 软取会让路由静默不注册**：插件 `apply` 时网关常常还没起来，
   于是按钮点了没反应。改成 `ctx.inject(['connection'], …)` 等它就绪再挂，并把"到底挂没挂上"
   记进状态工具（`界面路由：已挂上 / 未挂上`）——**报告事实，不推断**。
2. **`/api/*` 整片在鉴权层后面**：不带 cookie 打一个**根本不存在**的路径也回 `401 unauthorized`。
   所以早期我拿 `curl` 的 `unauthorized` 当"路由已注册"的证据是错的；真正的判据是
   `connection.fetch.register()` 有没有成功（现在由状态工具报）。
3. **客户端不许把"读不到"当"开"**：上一版请求失败时 `return true`，宿主明明关着、按钮却显示"联网"，
   还点不动。现在三态：`开 / 关 / 联网?`，失败把原因挂到 title，点一下是**重读**而不是猜方向去写。
## 注意

- **客户端半边要刷新页面才生效**（宿主在页面启动时加载客户端 bundle）；宿主半边装好即生效。
- 关掉只是**隐藏工具**：已经在跑的那一步里若还带着旧 toolSet，调用会被 guard 拒绝并给出理由，不会静默失败。
- 卸载插件**会把所有限制松开**（禁用 = 恢复宿主原有行为），不会留下"联网一直关着"。

## 来源

本插件为原创实现，未复制外部代码。按钮的槽位与客户端写法参照适配宿主客户端槽位的通行做法。
