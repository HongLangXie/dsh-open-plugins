# git-backup

把本机 DSH 的**插件清单与来源、工作区注册表、会话正文、engram 长期记忆**备份到 git 仓库的指定分支，**到点自己备份**，并支持换机恢复。会话正文可关（`includeSessions: false`）：**体积几乎全在会话上**（本机实测 189 个文件 / 54.9 MB，其余不到 1 MB），关掉后备份只剩几百 KB。

## 它解决什么问题

DSH 要当主要办公位置，那么这个环境里最值钱的东西——装了哪些插件（以及它们从哪来）、工作区怎么组织的、会话记录、engram 长期记忆——都散在 `$DSH_HOME` 的多个位置，官方没有备份。电脑崩了或换机就等于全部重来。

**不做**：工作区里的文件（太大）、`.credentials.yaml`（默认不做；`includeCredentials: true` 时才带，明文密钥）、webview 插件的运行数据（默认不做；`includeWebview: true` 时才带，**明文会话 cookie**）、`node_modules`（可重建）、多机实时协作与冲突合并（场景是换机，不是协同）。

## 自动备份：它什么时候自己动手

| 触发 | 判据 | 默认 |
| :--- | :--- | :--- |
| **间隔** | 按**运行时间**计时：DSH 一启动就从零算，每运行 N 分钟备一次（重启重新计时，不因为关机久了就一开机猛备） | 开，60 分钟 |
| **每日** | **本地日期**变了就补一次（每天最多一次），兜住"一天开好几次、每次都不够一个间隔" | 开 |

两条都能在设置页关掉（间隔填 0 = 不按间隔）；方式可选**覆盖式**（默认，远端提交数不涨）或**固化快照**。
**有界**：两次自动备份至少隔 10 分钟；失败不立刻重试；**连错 3 次自己暂停并写明原因**，
要人在设置页点「重新启用」（或工具 `git_backup_auto action=resume`）才恢复；内容与远端逐文件一致时**跳过推送**。
状态落在 `<DSH_HOME>/git-backup/auto-state.json`，设置页与 `git_backup_status` 都显示它。

## 远端长什么样

```text
<分支>/
|-- manifest.json       # 备份元信息：时间、机器名、文件校验、统计
|-- README.md           # 备份里的人话说明
|-- profile/<profile>/  # package.json / pnpm-lock.yaml / cordis.patch.yml / pnpm-workspace.yaml
|-- workspaces.json     # 工作区注册表
|-- sessions/...        # 会话正文（zstd jsonl，按工作区路径分桶；includeSessions: false 时不出现）
|-- settings.yaml       # 存在才带
|-- .credentials.yaml   # 存在且 includeCredentials: true 才带（明文，见设计文档 6.1）
|-- webview/            # 存在且 includeWebview: true 才带：sessions.json（各站明文 cookie）+ library.json（站点/历史/收藏）
|-- engram/             # engram 长期记忆（memory.md / pending.md / archive.md / state.json，存在才带；不在插件仓库）
`-- skills/...          # 存在才带
```

**场景隔离（0.5.1 起）**：装了 `dsh-plugin-scenes` 并存在 `<DSH_HOME>/scenes/config.json` 时，远端分支变成 `<配置分支>-<当前场景id>`（例如 `master-work`、`master-daily`），各场景各自一份、互不覆盖。备份只带**当前场景**启用的插件依赖，engram / webview 数据只在对应插件当前启用时才带；恢复只读当前场景分支并核对 `manifest.scene.id`。详见设计文档第十一节。

**提交模型**：远端分支 = N 个**固化快照提交** + 1 个**滚动提交**。

- 覆盖式备份：改写那个滚动提交并强推 → 提交数**不增长**；
- 固化快照：先把滚动提交**对齐到当前内容**、再在其上插一条空提交作为新的滚动提交，然后强推 → 提交数 **+1**，而被永久留下的是**你眼前这一份**。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。`dsh.bundle.patch` 是它能不能生效的开关 |
| `cordis.patch.yml` | 插件图层：把自己插进宿主 |
| `index.js` | 宿主半边入口（`name` / `inject` / `apply`） |
| `client.js` | 客户端半边：设置页（惰性 CJS 工厂，不是 ESM） |
| `src/paths.js` | **共享地基**：DSH 目录算法、会话文件读写、原子写 |
| `src/slug.js` | 标识符转换（凭据键段、工作目录名） |
| `src/token.js` | 令牌读写（走宿主 `credentials` 服务，不落盘） |
| `src/settings.js` | 插件自己的设置：仓库地址、分支、开关、自动备份的触发条件、是否带凭据文件（`includeCredentials`）与 webview 运行数据（`includeWebview`） |
| `src/inventory.js` | 插件清单与来源推导 |
| `src/collect.js` | 采集：把备份集读成内存树；以及"内容与远端是否一致"的判重 |
| `src/operations.js` | **动作核心**：备份/预览/恢复/状态/暂停的通用实现（工具层与界面层共用） |
| `src/auto-state.js` | **自动备份的纯逻辑**：触发判据、下次到点、连错与暂停；状态落盘 |
| `src/scheduler.js` | 自动备份的**定时器与执行**（`ctx.effect` 包住 → 可逆；一进程一份） |
| `src/restore.js` | 恢复：计划 + 应用（会话只增不改） |
| `src/restore-describe.js` | 恢复计划的中文摘要（`describePlan`；从 restore.js 拆出来，那个文件顶在 600 行上限） |
| `src/webview-data.js` | webview 运行数据的备份/恢复：`webview/sessions.json` + `webview/library.json`（本机已有同名文件就另存 `.restored-<时间戳>`） |
| `src/engram-data.js` | engram 长期记忆的备份/恢复：`engram/memory.md` / `pending.md` / `archive.md` / `state.json`（本机已有同名文件就另存 `.restored-<时间戳>`） |
| `src/restore-workspaces.js` | 恢复的工作区合并逻辑（会被拆出来的那部分） |
| `src/git.js` | git 通道的**语义层**：取远端、覆盖式/固化提交、强推 |
| `src/git-exec.js` | git 通道的**执行层**：起子进程、令牌应答脚本、错误渲染、命令原语（从 `git.js` 拆出来，那个文件顶在 600 行上限） |
| `src/repo-guard.js` | **推送守卫**：探测"这个远端谁能读"，`public` / `unknown` 时挡下推送 |
| `src/install.js` | **恢复的最后一步**：用宿主自带的 pnpm 在 profile 里跑安装 |
| `src/branches.js` | 远端分支查询（`ls-remote --heads` 的调用与解析） |
| `src/branch-name.js` | 分支名合法性（两边都要用，放一起会循环导入） |
| `src/worktree.js` | 工作树读写（写入镜像、读回备份树） |
| `src/tools.js` | agent 工具注册（薄层：解析参数 + 说人话） |
| `src/panel.js` | 设置页的宿主半边（typert 远程服务 + 描述符）；**手写服务要用 `bindPanelService()` 补 `typertRemote` 绑定**，否则网关每次都回 `gateway/binding-invalid` |
| `test/` | 测试。**全部跑在临时沙箱的假 DSH_HOME 上，不碰用户真实数据** |

## 怎么用

```powershell
cd <插件根>
pnpm run check                                          # 静态校验
pnpm run test                                           # 全仓库测试（沙箱）
node --test "plugins/git-backup/test/*.test.mjs"         # 只跑本插件
```

## 注意

- **自动备份默认是开的**（改这个插件的版本之后即生效）：它会按上面那两条规则往**已配置的私有仓库**推。不想要就在设置页关掉总开关，或把间隔填 0 且关掉「每天一次」。
- **令牌只进 DSH 的凭据服务**，不写进 `settings.json`、不进 git 配置、不进进程参数；默认也不进备份——只有 `includeCredentials: true` 时才带上 `<DSH_HOME>/.credentials.yaml`（明文，风险见设计文档 6.1）。
- **webview 运行数据是两个独立开关里的另一个**：`includeWebview: true` 才带上 `<DSH_HOME>/webview/sessions.json`（各站**明文 cookie + localStorage**）与 `library.json`（站点/历史/收藏）——使用者要的是"Edge 账户同步"那种换机体验，所以**仓库必须私有**；恢复时同样**不覆盖**本机已有文件，只另存 `webview/<名字>.restored-<时间戳>`。
- **engram 长期记忆不在插件仓库、在配置备份里**：记忆文件住在 `<DSH_HOME>/engram/`，`git-backup` 采集时始终带进备份树的 `engram/`（存在才带、不写空文件），所以把插件源码给别人时不会带出记忆；恢复时同样**不覆盖**本机已有记忆文件，只另存 `engram/<名字>.restored-<时间戳>`。
- **公开仓库一律拒推，没有放行开关**：这份备份里**有会话正文**（对话原文），所以推送前会做一次**真匿名探测**（清掉凭据助手、禁掉交互、不带令牌），判定远端匿名可读就**拒绝推送**。判定分四种：`local` / `private` 放行，`public` / `unknown` **都拒推**——"不确定"不算"私有"，也不给任何开关去放行。
- ⚠️ **备份里会有你在对话里贴过的任何密钥**：因为备份含会话正文，粘贴过的 token / API key 都会随正文进仓库。所以：仓库必须私有（守卫已强制）；**令牌请在设置页填、不要靠对话传**；一旦贴过就当作"已进备份"、用完轮换。
- **`client.js` 里 `require('react')` 不是引入依赖**：客户端基座冻结提供 React，插件不打包也不安装它（ 客户端半边一节）。这是本插件唯一一处"看起来像外部依赖"的写法，特此说明。
- 恢复默认**只出计划不动手**（要带 `apply: true` 才写盘），且会话按 id **只增不改**。
- **恢复 ≠ 插件装好了**：写回 `package.json` / 锁文件只是"声明"。要让第三方插件真的能用，恢复时加 `installPlugins: true`（会用**宿主自带的 pnpm** 在 profile 里跑 `install`），或者事后在 profile 目录里自己跑一次 `pnpm install`。不加的话恢复结果里会明确写出这一步。
- 会话文件是 zstd 压缩的 JSONL，**首行 header 里写死工作区路径**；"重新指定工作区"要同时改桶目录名、header 里的 `cwd`、以及 `workspace.json` 三处。
- `src/paths.js` 里的三个算法是**逐字符复刻** DSH 官方实现的（`projectKey` / `encodeSegment` / `generationLogFilename`），**不要"优化"它们**——复刻错了的症状是"会话写到另一个目录去了"，插件这边一切正常、DSH 那边就是看不见。

## 来源

本插件为原创实现，未复制外部代码。设计时参考过同类插件的**思路**，没有复制其代码：

| 参考 | 许可证 | 参考了什么 |
| :--- | :--- | :--- |
| `weibaohui/dsh-sync` | MIT | 反面参考：它每次同步建一个分支（本机实测堆了 20+ 个）、支持三套协议、冲突交 AI 合并、**令牌明文存 settings.json**。我们只保留"仓库 + 分支 + 令牌" |
| `dsh-simple-sync`（已装在本机） | MIT | 备份集的**文件范围**（`settings.yaml`、`.credentials.yaml`、`profiles/<p>/*`）以及"应用后跑 pnpm install"的做法 |

DSH 自身的目录算法与文件格式来自官方实现 `@deepseek-ai/dsh-session-persistence-jsonl` 与 `dsh-home-paths` 的**公开行为**，不是复制的代码。
