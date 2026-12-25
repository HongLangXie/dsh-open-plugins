# DSH Open Plugins

一组自用的 DeepSeek Harness（DSH）插件源码（共 37 个）。放在 GitHub 上**只为给 DSH 开源生态提供一些已经验证过的想法**，
不承诺维护、不发布 npm 包、不保证跟着新版 DSH 持续更新。
推荐用法是**拉取源码后自己维护**。

## 说明

- 其中 `youdao` / `yuque` 是已作废的旧插件（被飞书方案替代），代码保留供参考；`charter` / `progress` / `guard-check` / `crash-guard` / `model-ladder` 等有测试但未全部真机验证，按需取用。

- 每个子目录是一个**独立插件包**：有自己的 `package.json`、`cordis.patch.yml`、`index.js`、`client.js`（如有）与测试。
  里面不会互相 import，也不需要其他自有插件才能工作。
- 只放能与具体项目解耦的部分；和工作项目强相关的插件（VPN、内网服务、Jira、工具模式、LVGL 等）不在这里。
- 不包含任何凭据、账号、密钥或内网地址；所有这类内容都通过 DSH 宿主凭据服务 / 用户自己的设置文件提供。
- 各插件根目录的 License 见仓库根 `LICENSE`（MIT）。第三方插件（如果以后有）各自保留原有许可证。

## 插件一览

| 目录 | 包名 | 做什么 |
| :--- | :--- | :--- |
| `boot-toggles` | `dsh-plugin-boot-toggles` | 设置页「启动加载」：每个插件是否随 DSH 启动的开关 |
| `cookie-guard` | `dsh-plugin-cookie-guard` | 本地鉴权 Cookie 防爆（按当前 authority 作废旧端口的 `dsh-auth-*`） |
| `delegate` | `dsh-plugin-delegate` | 多子任务三档（默认 / 加速 / 加急），按会话独立，会话头部按钮 + 快捷键切换 |
| `drafts` | `dsh-plugin-drafts` | 把被宿主隐藏的空白会话中未发送的草稿列在输入框下方，一键点回去 |
| `engram` | `dsh-plugin-engram` | 长期记忆（单记忆、纯 Markdown、注入系统提示词、自动学习 / 待确认队列） |
| `git-repos` | `dsh-plugin-git-repos` | 对话上方 Git 面板：多仓库一览与提交图、暂存/提交/diff/分支/推送拉取（含 SSH 远程工作区） |
| `github` | `dsh-plugin-github` | GitHub 多账户：仓库 / issue / PR / Actions 查询与受控写操作 |
| `im-frontdesk` | `dsh-plugin-im-frontdesk` | 对 `im:` 会话注入「前台」系统提示词 + 每轮前 2 次工具调用硬闸门 |
| `md-to-pdf` | `dsh-plugin-md-to-pdf` | Markdown → PDF（本机 python-docx + LibreOffice Kit），预览页按钮 + 工具 `md_to_pdf` |
| `notify` | `dsh-plugin-notify` | 站内通知：侧栏入口 / 未读红点 / 弹窗 / 任务栏闪烁 / 提示音 / 历史 / 会话跳转 |
| `orchestrator` | `dsh-plugin-orchestrator` | 会话编排工具：跨工作区列会话、建会话投递任务、给停住的会话发「继续」 |
| `residue` | `dsh-plugin-residue` | 审计插件卸载后的残留并搬进可还原的隔离区（清理可手动或定时，有界） |
| `scenes` | `dsh-plugin-scenes` | 插件场景管理（工作 / 日常等），切场景即启用/停用对应插件 |
| `sentinel` | `dsh-plugin-sentinel` | 运行看护：一轮没跑完就留下证据与原因，重启后仍可查 |
| `session-gc` | `dsh-plugin-session-gc` | 按保留期清理已归档会话及其临时文件 / 截图 |
| `settings-groups` | `dsh-plugin-settings-groups` | 设置面板左栏分组：官方 / 我的插件 / 开源插件，只改摆法与折叠 |
| `shot` | `dsh-plugin-shot` | DSH 界面截图 / 后台点击（独立 headless 浏览器，零干扰） |
| `subagent-status` | `dsh-plugin-subagent-status` | 子智能体五态与状态变化台账（只读） |
| `token-usage` | `dsh-plugin-token-usage` | 模型 token 消耗统计（只读，按渠道/模型/会话，不上传） |
| `web-toggle` | `dsh-plugin-web-toggle` | 会话级「联网」开关：隐藏 / 放回 `web_search` 与 `web_fetch` |
| `webvault` | `dsh-plugin-webvault` | 网页账号与固定操作配方（密码进 DSH 凭据服务） |
| `webview` | `dsh-plugin-webview` | 对话上方的「网站」页签 + `page_*` 工具，让 agent 与使用者在同一页面操作 |
| `charter` | `dsh-plugin-charter` | 会话开工自检：核对工作区/分支/check，违规才注入（合格静默、只记账） |
| `client-guard` | `dsh-plugin-client-guard` | 写盘前拦住非法 client.js，并禁止会话让渲染器重载/导航 |
| `cordis-bash` | `dsh-plugin-cordis-bash` | 把宿主 cordis preset 复刻成 cordis-bash：只把 shell 面换成 Windows 原生 bash |
| `crash-guard` | `dsh-plugin-crash-guard` | 崩溃后的自愈：profile 被崩溃保护摘掉时从备份恢复 bundles 与 patch |
| `feishu` | `dsh-plugin-feishu` | 飞书云文档：搜索、读取、新建与编辑，含上传与批量迁移 |
| `git-backup` | `dsh-plugin-git-backup` | 把插件清单、工作区、会话正文、engram 记忆备份到 git 分支并支持换机恢复 |
| `guard-check` | `dsh-plugin-guard-check` | 插件自检 + 更新与填补 + 版本适配（第三方符号级判定与精确版本豁免） |
| `model-ladder` | `dsh-plugin-model-ladder` | 子智能体按任务难度自动选模型：便宜的够用就用便宜的，疑难继承主智能体 |
| `preface` | `dsh-plugin-preface` | 开工前言：把使用者的常设要求注入系统提示词，按会话档次裁剪并行段 |
| `progress` | `dsh-plugin-progress` | 进度自检与循环提醒：判断是否原地打转并提醒，不强行停止会话 |
| `split-entry-top` | `dsh-plugin-split-entry-top` | 把 dsh-split-workspace 的分屏入口从左下角挪到会话头部右上角 |
| `ui-guard` | `dsh-plugin-ui-guard` | 工具派发前机械拒绝抢焦点/真实鼠标键盘/破解凭据等危险本机操作 |
| `web-search-deepseek-account` | `dsh-plugin-web-search-deepseek-account` | 把 web_search 换成 DeepSeek 账号的 deepseek-flash 原生联网搜索 |
| `youdao` | `dsh-plugin-youdao` | 有道云笔记：本地只读模式 + 浏览器会话/Cookie 模式，列目录/读正文/新建与追加 |
| `yuque` | `dsh-plugin-yuque` | 语雀：令牌认证，读知识库/文档、新建更新删除、搜索 |

## 怎么装

每个子目录都是一个独立插件。在 DSH 里用插件管理器 `install_bundle`，或用命令行：

```powershell
# 本地源码（开发期）
dsh plugin --profile desktop add "link:<本仓库目录>/<插件目录>"

# 或者直接从 GitHub 子目录安装（前提：git 可达）
dsh plugin --profile desktop add "git+https://github.com/HongLangXie/dsh-open-plugins.git#path:/<插件目录>"
```

装好后按各插件 README 的「怎么用 / 怎么装」小节确认（有的插件有设置页，有的只有工具，有的要客户端半边刷新一次页面）。
每个插件目录有自己的 `README.md`，里面写了它的能力、边界、数据落在哪个 `<DSH_HOME>/…` 子目录。
测试都可以在该插件目录下直接跑：

```powershell
cd <插件目录>
node --test test/*.test.mjs
```

## 边界

- **不维护**：这些代码是个人工作流里攒出来的，验证以各自 `test/` 为准；对新版 DSH 的兼容性不做保证。
- **无凭据**：`github` / `webvault` 等插件的令牌与密码只进宿主凭据服务；源码里没有硬编码账号。
- **按需取用**：喜欢某个想法就拿走那个目录自己改；不需要的部分不必全装。

## License

MIT（见根目录 `LICENSE`）。
