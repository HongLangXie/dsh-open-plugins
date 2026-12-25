# notify（通知）

站内「通知」：侧栏入口带未读红点；新通知到达时右下角弹窗 + 任务栏闪烁 + 提示音；
通知有历史（可设保留天数、可清除）；来自会话的通知可一键跳回原会话，或在同一工作区新建会话处理。

## 怎么用

- **agent 发通知**：调用工具 `notify_send`（`title` 必填，`text` / `source` 可选）。会自动带上调用方会话 id 与工作区路径。
- **定时任务 / 脚本发通知**：往 `<DSH_HOME>/notify/inbox.jsonl` 追加一行 JSON：
  `{"title":"标题","text":"正文","source":"定时任务","sessionId":"可选","workspacePath":"可选"}`
  插件目录里的 `tools/notify.mjs` 就是干这个的：`node tools/notify.mjs --title "标题" --text "正文"`。
- **界面**：侧栏「通知」→ 全部 / 未读；点开条目自动标已读；「标为未读」「全部已读」「清除历史」；
  「设置」里可改历史保留天数（0 = 永久）、提示音（静音 / 叮咚 / 清脆 / 柔和 / 三连音 / 自定义文件）、音量、
  弹窗提醒、任务栏闪烁、提示音开关。
- **弹窗**：右下角卡片，带未读角标；「查看」打开通知页并标已读；「暂不处理」只关弹窗、保留未读。
  点击窗口任意位置、窗口获得焦点或从最小化恢复时，弹窗消失、任务栏闪烁停止；**红点保留到查看通知**。
- **会话**：来自会话的通知有「跳转到会话」（`uiWorkspace.openSession`）与「新建会话处理」
  （在来源会话所在工作区 `uiWorkspace.startSession`，输入框自带引用格式的通知内容，不自动发送）。

## 数据

都在 `<DSH_HOME>/notify/`：

| 文件 | 内容 |
| :--- | :--- |
| `notifications.json` | 历史通知（`id / time / title / text / source / sessionId / workspacePath / read / readAt`） |
| `settings.json` | `retentionDays`（默认 30，0 = 永久）、`sound`、`volume`、`soundEnabled`、`popupEnabled`、`flashEnabled`、`customSoundPath` |
| `inbox.jsonl` | 外部投递队列（只追加；重复 id 自动跳过，没有 id 的行用整行哈希当 id） |

## 路由（`/api/notify/*`）

`GET state`、`GET events`（SSE：`new` / `change`）、`POST read`、`POST clear`（要 `confirm: true`）、
`POST settings`、`POST dismiss`（停止任务栏闪烁）、`POST send`、`GET sound`（自定义提示音文件）。

## 任务栏闪烁

`src/flash.js` 常驻一个 PowerShell 辅助进程（`src/flash.ps1`），只调用 `user32!FlashWindowEx`
（`FLASHW_ALL | FLASHW_TIMER` 开始、`FLASHW_STOP` 停止），不抢焦点、不挪鼠标、不模拟输入。
非 Windows 平台跳过。

## 文件

| 文件 | 职责 |
| :--- | :--- |
| `index.js` | 宿主入口：存储、路由、工具、inbox 监听、清理定时器、闪烁辅助进程 |
| `src/store.js` | 历史/设置/投递队列的读写、保留期裁剪、去重 |
| `src/routes.js` | `/api/notify/*` 路由与 SSE |
| `src/flash.js` + `src/flash.ps1` | 任务栏闪烁辅助进程 |
| `src/inbox.js` | 监听 `inbox.jsonl` 并入库 |
| `src/tool.js` | 工具 `notify_send` |
| `client.js` | 客户端半边：侧栏入口、通知页、弹窗、提示音、设置 |
| `test/` | 单测（存储、设置、路由、工具、闪烁命令） |
