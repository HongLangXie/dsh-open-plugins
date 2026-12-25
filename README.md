# DSH Open Plugins

一组自用的 DeepSeek Harness（DSH）插件源码。放在 GitHub 上**只为给 DSH 开源生态提供一些已经验证过的想法**，
不承诺维护、不发布 npm 包、不保证跟着新版 DSH 持续更新。
推荐用法是**拉取源码后自己维护**。

## 说明

- 每个子目录是一个**独立插件包**：有自己的 `package.json`、`cordis.patch.yml`、`index.js`、`client.js`（如有）与测试。
  里面不会互相 import，也不需要其他自有插件才能工作。
- 只放能与具体项目解耦的部分；和工作项目强相关的插件（VPN、内网服务、飞书桥、LVGL/工具箱等）不在这里。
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
