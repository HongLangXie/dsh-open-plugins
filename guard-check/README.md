# dsh-plugin-guard-check

**插件的定时自检调度器**（当前 **0.10.0**）：到点自动起一个独立会话，跑完插件自带的体检（`src/check.js`），把结论留在会话里，再自动归档；0.5.0 起还会在**不越界的前提下**自动升级，并在「坏了又没人管」时起会话自建填补；0.6.0 起多了**版本适配**——DSH 升版后，把自己维护的插件被版本门槛挡住的问题当场修掉；0.7.0 起对**被挡的第三方**补一道**符号级判定**；0.8.0 起对方符号齐全、原本就在启用清单里的被挡第三方，按宿主原生的**精确版本豁免**临时放行（每轮有界、崩溃后由 crash-guard 只隔离刚放行的那几个，同一 `包@版本` 被隔离后不再自动放行）；0.9.0 起新增**版本不一致插件管理**：设置页「第三方自检」里只列版本不符合当前 DSH 的已装插件，**版本符合/升级后自动移出列表并撤销过期豁免**，每条都能手动启用或关闭（启用 = 精确版本豁免 + 加回启用清单；关闭 = 停用 + 撤销豁免）。0.10.0 起新增**DSH 更新前预检**：点击 Web 侧栏的更新按钮时，先按宿主同一套版本门槛判据列出可能不能用的插件（分已启用/已关闭），弹窗询问「暂不更新 / 仍然更新」。

## 为什么做这个

体检本身（`src/check.js` + `src/probes.json`）已经能回答「第三方插件变了什么、功能还在不在」，但它要人记得去跑。
这个插件负责**什么时候跑、在哪儿跑、跑完怎么收尾**：

1. 到点判据是纯函数（`src/plan.js`），不受定时器精度影响；
2. 命令行检查由插件自己跑（不花模型 token），只把结果投进新会话，让模型用几行说结论；
3. 会话跑完调 `workspaceController.archiveSession` **归档**（宿主原生能力，隐藏不是删除，随时可恢复）；
4. 有界：一次只跑一个、失败不紧贴重试、连续失败 3 次自动暂停，等人处理。

**0.4.x 只体检、不处置**：查出「过期 / 坏掉 / 有新版」也只是一句话，没有下文。0.5.0 补的就是「下文」——
见下面的「更新与填补」。

## 本目录内容

| 文件 | 职责 |
| :--- | :--- |
| `index.js` | 宿主入口：注册工具 + 起调度（`ctx.effect` 撤销、按 DSH_HOME 去重） |
| `src/plan.js` | **纯判据**：`planRun({settings, state, now})` 决定这一轮到没到；失败计数与暂停 |
| `src/runner.js` | 一次完整动作：跑 guard → 建会话 → 投递 → 等完 → 归档 → 落状态 |
| `src/settings.js` | 设置归一化（盘上优先、profile 配置兜底、默认值在插件里） |
| `src/state.js` | 调度状态原子读写（`<DSH_HOME>/guard-check/state.json`） |
| `src/tools.js` | 工具 `guard_check`（status / run / set） |
| `src/home.js` | 解析 `DSH_HOME` |
| `src/check.js` | 体检核心：比对版本 / 文件数 / 指纹 / 外呼域名，跑入口 / patch / 本地状态 / 端口探针；基线落 `<DSH_HOME>/plugin-guard/ledger.json` |
| `src/probes.json` | 探针定义（每个包看哪些文件 / 目录 / 端口） |
| `src/upstream.js` | **上游比对**：npm registry（`dist-tags.latest` + `time[latest]`）或 `github:`（默认分支 + 该分支版本号）；查不到一律 `unknown` |
| `src/decide.js` | **纯判据**：每包算一个动作（`update` / `replace` / `wait-author` / `wait-retry` / `report` / `ok`），含冷却与每轮名额 |
| `src/tarball.js` | 下载目标版本 tgz 并在**内存里**解包（不落盘） |
| `src/review.js` | **静态预审**：入口 / patch、文件数与解包体积、新增外呼域名、体积比、生命周期脚本 |
| `src/host.js` | 宿主服务薄封装（`pluginManager` / `sessionController` / `workspaceController`），软依赖：缺了也不炸 |
| `src/update.js` | 更新一道的编排：预审 → `updateBundle` → 复核 → 不过就回滚 |
| `src/phase.js` | 体检之后的那一段：上游解析 → 判据 → 按设置执行（升级 / 自建 / 报告），每一步失败只变成报告里的一行 |
| `src/replace.js` | 起新会话做自建填补：标题、提示词、许可证闸门、验收标准 |
| `src/actions.js` | 处置台账（`<DSH_HOME>/guard-check/actions.json`）：冷却与追溯 |
| `src/compat.js` | **版本适配**：复刻宿主的兼容判据（`engines.dsh` 优先，否则看 `@deepseek-ai/dsh*` peer），只给 `link:` 本机源码插件放开 peer 范围，第三方只报告；asar 读取（拿运行时版本）；semver 判定见 `src/range.js`（这里 re-export） |
| `src/range.js` | 零依赖的完整 semver 范围判定（0.10.0 从 `compat.js` 拆出）：与宿主 `semver.satisfies(..., { includePrerelease: true })` 对齐——比较符、`^`/`~`/`~>`、x-range、连字符区间、`||`、空/非法范围 |
| `src/preflight.js` | **DSH 更新前预检**（0.10.0）：`hostRequirements` 复刻宿主 `evaluatePluginCompatibility` 的版本门槛判据；`preflightUpdate({profileDir, targetVersion?, channel?, currentVersion?})` 只读列出风险行（`enabled` 区分启用/关闭、`unmet`、`problem`、`fix:'adapt'|'none'`、`currentlyUnmet`）；`latestDesktopVersion` 查 Desktop 更新 feed 取发布版本 |
| `src/compat-probe.js` | **第三方符号级判定**：抽插件从 `@deepseek-ai/*` 具名导入的符号，与 DSH 安装包里同一包**现在导出的名字**比对；缺符号/缺包 = 强证据「放开也 import 失败」 |
| `src/exempt.js` | **第三方临时放行**（0.8.0）：只对当前已选中（`dsh.profile.bundles`）且符号级判定 `symbols-ok`、未被隔离的第三方，走宿主原生 `pluginManager.setVersionExemption(..., acceptRisk=true)` 授权精确版本豁免；放行台账 `<DSH_HOME>/guard-check/exemptions.json`（guard-check 写、crash-guard 读并标隔离） |
| `src/managed.js` | **版本不一致插件管理**（0.9.0）：`listVersionMismatches()` 只列 `unmetRequirements` 非空的已装插件（版本符合自动不在列表）；`setVersionMismatch()` 手动启用（授权精确版本豁免 + `setBundleEnabled(true)`，清隔离标记）/ 关闭（`setBundleEnabled(false)` 后撤销那一对豁免并清台账）；`readActiveExemptions()` 先问宿主、没有就退回读 `compatibility.json` |
| `src/cleanup.js` | **版本符合后自动移除管理**（0.9.0）：`findStaleExemptionKeys()` 找出已卸载 / 版本变了 / 当前版本已满足要求的豁免键；`revokeStaleExemptions()` 走宿主撤销（不可用时文件级摘键并留 `.bak-guard-*`），并从放行台账删掉过期条目 |
| `test/managed.test.mjs` / `test/exempt.test.mjs` | 版本不一致插件管理、临时放行的判据与宿主调用测试（临时目录 + 模拟 `pluginManager`） |
| `test/preflight.test.mjs` | 更新前预检：宿主版本门槛判据（含坏 manifest）、启用/关闭分组、目标版本与 feed、panel 入参校验、只读 |
| `test/plan.test.mjs` | 判据测试：填固定时间断言，不等定时器 |
| `test/decide.test.mjs` / `test/upstream.test.mjs` / `test/tarball.test.mjs` / `test/review.test.mjs` | 处置判据、上游解析、内存解包与预审的纯函数测试 |
| `test/compat.test.mjs` | 版本适配：范围比较、分类、真改 manifest + 备份 + 幂等、拿不到版本就不猜 |
| `test/compat-probe.test.mjs` | 符号判定：具名导入解析、导出名解析、四种结论、本机 asar 真读 |

## 版本适配（0.6.0）

DSH 每次升版，卡住的往往不是功能，而是**版本门槛**：宿主加载插件前会判 `engines.dsh` / `@deepseek-ai/dsh*` 的 peer 范围，不满足就**整行拒掉**（插件页里连条目都没有）。过去的办法是一个个等作者发版。

这一节做的是：**开机检查时把这条门槛自己修掉**，但只对自己维护的代码。

1. **判据与宿主一致**（`src/compat.js` 的 `unmetRequirements`，对照 `@deepseek-ai/dsh-app-boot/src/plugin-compatibility.ts`）：
   manifest 有自己的 `engines.dsh` 就它单独决定、peer 全忽略；否则每条 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer 都要满足；`workspace:^` 按运行时版本算。
2. **只动 `link:` 本机源码插件**：把当前运行时版本并进不满足的那几条 peer（`^0.2.1-rc.1` → `^0.2.1-rc.1 || ^0.3.0-rc.4`），改前备份到 `<DSH_HOME>/guard-check/compat-backup/`，改后重读复核，复核不过就**原样写回**。
3. **第三方 registry 包只报告、不改声明**（不改 `engines.dsh` / peer，也不放宽范围）；它们走下一节的「符号级判定 + 临时放行」。作者用 `engines.dsh` 显式限定的也不自动改——那是作者意图，不是疏漏。
4. **生效时机**：manifest 是加载时读的，所以适配本身**要等下一次重启**才生效；报告里会点名「需要重启一次让适配生效」。
5. **上限**：每轮最多 `maxAdapts`（默认 10）个；同一包改动是幂等追加，不会越改越长。

运行时版本从哪来：先看 `DSH_INSTALL_DIR` 下的 `package.json`（Electron 里 asar 路径可读），读不到就自己解 `app.asar` 的头去取 `@deepseek-ai/dsh` 的版本；**拿不到就报「跳过」，绝不猜**。

## 第三方：符号级判定（0.7.0）

版本适配对第三方不改声明，但「只报告」不等于「没有证据」。这一节回答的是：**这个第三方插件在 0.3 下到底能不能被 import。**（0.8.0 起，符号齐全的会接着走下一节的「临时放行」。）

1. **抽它真的用了什么**（`scanPluginImports`）：扫插件目录的 `*.js/*.mjs/*.cjs`（跳过 `node_modules`/`dist`/`docs`，24 MB 上限），只认 `import { a, b } from "@deepseek-ai/…"` 这种**具名导入**。
2. **看 DSH 现在还剩什么**（`probeAgainstAsar`）：解 `app.asar` 的索引，按同一个包的 `exports["."]` / `main` 读入口产物，抽出它现在导出的名字。
3. **结论只有四种**：
   - `静态符号齐全` → **能开**：自动走宿主的**精确版本豁免**临时放行（见上一节「第三方：临时放行」），崩了只隔离它；人工也可在插件管理页 / `dsh plugin allow-version` 接受风险；
   - `0.3 里已没有它用的导出 / 已没有那个包` → **开了也 import 失败**，只能等作者或 vendor 自建；
   - `没有具名导入 DSH 包` → 静态判不出（多为纯客户端/协议插件），按第一条或等作者；
   - `读不到安装包` → 明确说没判，不编。
4. **这是否证工具，不是安全证明**：只看导出名，不看语义/签名变化，也覆盖不到动态拼出来的导入。它的价值是**把「等作者」与「其实能开」分开」，不是给第三方背书。

## 第三方：临时放行（0.8.0，2026-12-22 使用者定的方向）

DSH 升版后，被版本门槛挡住的第三方插件不再只是「报一行然后禁用」——**符号齐全的临时放行，崩了只关有问题的那个**。

1. **谁能被放行**（`src/exempt.js` 的 `planExemptions`，纯函数）：`planCompat` 判为 `report` 的 registry 第三方里，**当前就在启用清单**（`dsh.profile.bundles`）里的，且符号级判定是 `symbols-ok`，且台账里没有 `quarantined: true`（没被隔离过）。不在 bundles 里的（使用者自己关掉的）**一律不碰**；`no-dsh-imports` / `missing-symbols` / `missing-packages` 只报告。
2. **怎么放行**（`grantExemptions`）：只调宿主原生 `pluginManager.setVersionExemption(包@版本, 运行时版本, true, true)` 写进 profile 的 `compatibility.json`；**不改任何第三方 manifest / engines / peer**。每轮最多 `maxExempts`（默认 5，1~20，可在 `guard_check(action="set")` 里设；开关 `autoExemptCompat`，默认开）。授权失败的进 `failed`，不记账；放行台账 `<DSH_HOME>/guard-check/exemptions.json` 逐条记 `{name, version, runtime, grantedAt, application}`。
3. **崩了怎么办**：`crash-guard` 0.5.0 启动时（或 `crash_guard_heal(confirm=true)` 时）先读台账，**有崩溃证据且放行在最近 6 小时归因窗口内**的条目，由 `src/exempt-rollback.js` 的 `quarantineExemptions` 对每一条执行：① 撤销那一对 `包@版本 / 运行时` 的精确豁免（宿主 `setVersionExemption(..., false, true)`；没有宿主就文件级摘 `compatibility.json` 里那一对并留 `.bak-guard-*`）；② 停用那一个 bundle（宿主 `setBundleEnabled(name, false)`；没有宿主就从 `dsh.profile.bundles` 摘掉并留备份）；③ 台账标 `quarantined: true`。**其余插件不动**，然后 `healOnce` 照原有逻辑把缺的 bundles/patch 从健康快照恢复回来（被隔离的名字不进恢复清单）。已被隔离的 `包@版本` 在 guard-check 下一轮 `planExemptions` 里直接 `skip`（等作者更新或人工解禁）。作者发了新版本（`包@新版本`）就是新的 key，自动重新评估。
4. **没崩溃就不动**：`crashEvidence`（最近崩溃日志或崩溃日志比健康快照新）不成立时不隔离任何放行中的插件；超过 6 小时窗口的旧放行不被后来无关的崩溃连坐。放行台账损坏/读不到时 `crash-guard` 当作没有记录（不动，不抛）。
5. **验证边界**：纯函数 + 模拟 `pluginManager` 的单测覆盖；真实宿主 `setVersionExemption` / `setBundleEnabled` 的调用路径对齐宿主 `src/index.ts`；**真机崩溃隔离未实际制造崩溃验证**（台账隔离逻辑在临时目录用 fake pm 与文件级兜底各验过）。

## 版本不一致插件管理（0.9.0，2026-12-22 使用者要求）

> 需求（2026-12-22）：重新加回启用清单后，需要有一个地方管理这类版本不符合的插件；版本符合后自动移出管理，不符合时可以选择启用或关闭。宿主插件管理页无法打开这类版本不一致的插件；即使使用者决定可以更新后再关闭，也不应强制不允许打开。

**在哪里**：设置页 →「第三方自检」→「版本不一致插件管理」一组（客户端 `mismatch` / `mismatch_set` 两个 remote 方法，与 `src/panel.js` 的 `panelInvocations()` 一一对应）；工具侧 `guard_check(action="mismatch")` 列、`mismatch_enable(name)` / `mismatch_disable(name)` 开/关。

**管哪些**：只列**版本不符合当前 DSH 运行时**的已装插件（`src/compat.js` 的 `unmetRequirements` 非空）——每行显示包名@版本、当前启用/关闭、豁免是否生效、符号级判定（`symbols-ok` / `missing-symbols` / `no-dsh-imports` …）、是否崩溃后被隔离。

- **版本符合就自动移出管理**：作者发了新版 / 升版后已满足要求 / 已卸载 → `listVersionMismatches` 不再列出（`unmetRequirements` 为空）；同时 `runCompatPhase` 每轮调用 `findStaleExemptionKeys` + `revokeStaleExemptions` 自动撤销它的过期精确版本豁免并从放行台账删掉旧条目（宿主不可用时文件级删 `compatibility.json` 键并留 `.bak-guard-*`）。
- **版本不符合可以手动选择启用或关闭**：
  - 启用（`setVersionMismatch(..., enabled:true)`）：若当前版本不满足要求且没有生效的精确版本豁免 → 走宿主 `setVersionExemption(包@版本, 当前运行时, true, true)` 授权；再 `setBundleEnabled(name, true)` 加回启用清单；记入放行台账（`manual: true`，**清掉 `quarantined` 隔离标记 = 人工解禁**）。之后崩了照旧由 crash-guard 隔离。缺导出/包（`missing-symbols` / `missing-packages`）的插件页面会标「启用也会失败」，CLI 仍可强制尝试（`canEnable` 只供界面提示）。
  - 关闭（`enabled:false`）：先宿主 `setBundleEnabled(name, false)`，成功后撤销那一对 `包@版本 / 当前运行时` 的精确豁免（`setVersionExemption(..., false, true)`），再清掉放行台账条目；**别的运行时版本 / 别的插件的豁免与台账条目不动**。
  - 授权失败 / 停用失败 / 宿主没有 `pluginManager`：如实返回失败原因，不记账、不留假台账；启用中途失败会把刚授权的豁免撤回去。
- **边界（如实）**：全部写动作只走宿主原生 `pluginManager`（`setVersionExemption` / `setBundleEnabled`）；没有宿主时只读不写。单测（临时目录 + fake pm）覆盖列表过滤、启用/关闭、失败路径、过期清理；**真实界面里按钮点击、宿主真机放行/撤销路径未在本次验证**（旧版 DSH 内置插件管理页仍可能对版本不一致的行不给启用开关——那是宿主页面本身的限制，本管理页在「设置 → 第三方自检」里，不依赖它）。

## DSH 更新前预检（0.10.0，2026-12-22 使用者要求）

> 需求（2026-12-22）：点击 DSH 更新选项后，先检测有哪些插件可能不能用，再弹窗询问是否更新；否则一旦更新，常常一片插件都不能用。

**做法**：Desktop 的更新检查 / 下载 / 安装全在主进程（`lib/main.js` 的 `DesktopUpdateCoordinator` + 原生对话框），Web 插件没有能拦主进程的扩展点；Web 侧能点到的「更新」入口是设置通用页渲染在侧栏的更新指示按钮（`DesktopUpdateIndicator`，经 preload 的 `dshDesktop.updates.open()` 发 IPC）。本插件在 `window` 捕获阶段接住这个按钮（`button[aria-label][aria-disabled]` 且 class 是 `<hash>_indicator`）的点击，先向宿主半边要预检结果，弹自己的确认框：

- **暂不更新**（默认焦点 / Esc / 点遮罩）：关闭弹窗，**不调用 `updates.open()`**，主进程收不到请求 → 不检查、不下载、不安装、不改任何设置。
- **仍然更新**：关闭弹窗后调用同一个 `dshDesktop.updates.open()`，后续完全走 DSH 自己的流程（宿主仍会在安装前再确认一次）。
- 弹窗挂在 `shell.overlay` 并 portal 到 `document.body`（z-index 4000，盖过右侧任务栏），用宿主主题令牌，标题 / 目标版本 / 已启用风险项 / 已关闭风险项 / 说明分开显示。
- **0.10.1 修夜间主按钮白底白字**：「仍然更新」原来用 `brand-primary` 做底 + 写死 `#ffffff` 文字；宿主主题里 `brand-primary` 日间近黑、夜间近白，夜间就成了白底白字的一整块白。改为跟宿主 `Button` 的 primary 同一对令牌：底 `button-primary-fill`、文字 `label-primary-foreground`（日间白字 / 夜间深字），日夜两档都清楚可读。

**预检结论（`src/preflight.js`，只读）**：

1. **判据与宿主一致**：复刻 `dsh-app-boot/src/plugin-compatibility.ts` 的 `evaluatePluginCompatibility`：`engines.dsh` 在就单独决定、peer 全部忽略；否则每条 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer 都要满足；`workspace:^ / ~ / *` 按目标版本算；预发布标签参与（includePrerelease）。范围判定在 `src/range.js`（完整复刻 node-semver 7 的规则；旧的最小实现已换掉——它会把 `^0.3.0` 对 `0.3.0-rc.4`、带空格的 `>= 0.3.0-rc.1 < 0.4.0`、`~1.2.3` 等判错）。manifest 形状不合法（engines / peer 类型不对、不满足时缺 name / version）宿主会抛错拒载，这里同样列为风险（`invalid-manifest`）；读不到 manifest 的列为 `manifest`。
2. **分已启用 / 已关闭**：在 `dsh.profile.bundles` 里的为已启用（更新后会被版本门槛挡住的就这些）；已安装但不在 bundles 里的列为已关闭（更新后仍保持关闭）。版本符合目标的不出现。
3. **目标版本**：用更新提示的 `presentation.version`；同时按当前通道查一次 Desktop feed（`<app-update.yml 里的 url>/<channel>.yml` 的 `version`）；两者都有取较高者，提示过期也不误判；feed 查不到但有提示版本就用提示版本（结果里 `feed.error` 说明）；都没有 → 弹窗显示「预检没有完成：无法确定目标版本…」，仍由使用者选暂不更新 / 仍然更新。feed 的版本是 Desktop 发布版本，随附 DSH 运行时按同版本估算（本机 `desktop-runtime.json.release.version` 与 Desktop 包版本一致）。
4. **`link:` 自己维护的插件**：只有 peer 不满足 → `fix:'adapt'`（更新后 guard-check 的版本适配可自动并进新版本）；`engines.dsh` 或 registry 第三方 → `fix:'none'`（预检不动任何东西；更新后在「版本不一致插件管理」里手动开/关）。`currentlyUnmet` 标出「当前就靠精确版本豁免在用」的插件。
5. **只查版本门槛，不查运行时 API**：能加载但调用报错（例如 0.3 的 admission API 变化）静态预检看不见，界面与工具文本都写明，不把它当安全证明。

**工具入口**：`guard_check(action="preflight", targetVersion="0.4.0-rc.1")` 只读输出同样结论（已启用 / 已关闭分段）；设置页 remote 方法 `preflight({targetVersion?, channel?})`（`panelInvocations` 与客户端 `REMOTE.descriptors` 对齐）。

**边界（如实）**：
- **原生菜单 / 强制更新拦不到（宿主边界，有证据）**：`lib/main.js` 里应用菜单的「检查更新」直接 `click: () => openUpdatePrompt(true)`（主进程函数，L27078–27082）；强制更新走主进程的 `DesktopMandatoryUpdatePolicy` + `DesktopMandatoryUpdateWindow`（L27478–27530），`openUpdatePrompt` 在 `isMandatory()` 时直接转到 `mandatoryUI`（L26835–26839）。插件所在的 Host 进程包（`@deepseek-ai/dsh-desktop-host/lib/index.js`）没有任何更新触发 / 拦截入口，只在主进程安装前被问一次 `update-tasks`（`installDesktopUpdateTaskControl`：`inspect` / `lock` / `unlock` 任务占用，不提供插件钩子）。全量只读扫 asar：`dsh-desktop:updates-open` / `updatesOpen` 只出现在 `lib/main.js` 与 `lib/preload-app.cjs`，`@deepseek-ai/*` 里 0 处。插件层没有可行补法；覆盖它们必须在宿主主进程加前钩子（本轮不改宿主 / 安装目录）。
- **只查版本门槛，不查运行时 API（有证据）**：宿主的 `evaluatePluginCompatibility` 只读 manifest 的 `engines.dsh` 与 `@deepseek-ai/dsh*` peer，不 import 插件、不比对 API；预检只有目标版本号（feed），目标 DSH 运行时包要安装后才在磁盘上；guard-check 的符号级判定也只读当前已装 asar。加载后 API 变化（如既有 `dsh-our-free-model` 的 admission 报错）不在预检结论里。要提前发现得先拿到目标运行时并做符号 / 类型比对或试启动。
- 预检在点击那一刻做、只读；不自动替使用者关插件、也不提前授权豁免。
- **真机验证（2026-12-22 晚，只读查真实 `dsh-app://app/` 渲染器）**：
  - **已真机验证**：`globalThis.dshDesktop` 存在、`protocolVersion=1`，`updates` 键为 `channels/status/open/subscribe`；`Object.isFrozen(dshDesktop)=true`、`Object.isFrozen(updates)=true`，`window.dshDesktop` / `updates.open` / `updates.status` 的属性描述符都是 `{configurable:false, writable:false}` → 插件不能改写桥，只能靠 DOM 捕获；真实 `updates.status()` 返回 `{phase:'idle'}`、`channels.get()` 返回 `{channel:'stable',unlocked:false,changing:false}`；idle 时真实页面 0 个 `button[aria-disabled]`（没有更新按钮可点），唯一 `*_indicator` 元素是 SegmentedTabs 的 `<span class="_095geW_indicator">`（非 button、无 aria-label/aria-disabled）→ 不会被误拦；真实 `window` 的 click 监听用 `getEventListeners(window)` 查到 `capture:true, passive:false, name:'onClick'`，函数体含 `updateButtonOf` / `runPreflight` → 拦截器已挂在真实页面。之后把临时验证钩子还原（SHA256 与提交版本一致），真实页面无验证全局残留、无预检 UI 元素。
  - **真机触发**：临时验证钩子（不提交）在真实页面用「与更新按钮同形的假事件对象」调用已注册的真实捕获监听 → `preventDefault / stopImmediatePropagation / stopPropagation` 全部被调用；随后走真实 `updates.status()` → 真实 `channels.get()` → 真实 Host 面板 `preflight` → 真实 feed（`stable` → `0.3.0-rc.4`），得到 `phase:'ready', targetVersion:'0.3.0-rc.4', currentVersion:'0.3.0-rc.4', counts:{enabled:4,disabled:0,installed:67}, feed:{checked:true,channel:'stable',version:'0.3.0-rc.4'}`，4 行是 `@caob23/dsh-browser-control@1.0.19`、`@michengai/dsh-im-connect@1.0.37`、`dsh-bash-native@0.3.7`、`dsh-our-free-model@2.1.0`。不同形假目标（非 `_indicator` class / `aria-disabled="true"` / 缺 `aria-disabled` / 无 button）不被拦截、gate 不变；DOM button 数前后同为 168、无新增对话框。该真机触发用假事件 + 临时钩子抑制了弹窗呈现，**弹窗的实际渲染与两按钮行为只在后台 headless 验证**。
  - **仅 headless 模拟验证**：`test/preflight.test.mjs` 覆盖判据 / 分组 / 坏 manifest / 目标版本 / feed / panel；后台 `shot_act` 用同样按钮属性 + 假 `dshDesktop.updates` 桥真点 → 弹窗显示真实 profile 对目标 `0.4.0-rc.1` 的 8 个已启用 + 1 个已关闭风险项；「暂不更新」后 `open()` 调用 0 次、「仍然更新」后 1 次；日夜各截图核对：日间卡片底 (255,255,255)、主文字 18.9:1、次要文字 6.5:1；夜间卡片底 (44,44,46)、主文字 13.3:1、次要文字 7.0:1，无白底白字 / 白底浅灰。
  - **0.10.1 主按钮配色修复（headless 真渲染）**：临时 headless-only 演示补丁（不提交，验完按 SHA256 还原）在后台 DSH GUI 里用假 `dshDesktop.updates` 桥自动触发真实预检（真实 Host 返回 5 条已启用风险，目标 `0.3.0-rc.5`），`shot_act` 日夜各截一张：夜间「仍然更新」为近白底 + 深色字（可读），日间为近黑底 + 白字；无白底白字。回归测试钉住主按钮必须用 `button-primary-fill` + `label-primary-foreground` 成对令牌。
  - **无法验证（下次新版出现时的真机步骤）**：真机 Desktop 在真有可用新版时从点侧栏更新按钮 → 预检弹窗 → 暂不更新 / 仍然更新 → 宿主下载 / 安装确认的整链。当前 feed 最新 = 本机 `0.3.0-rc.4`，真实页面 phase=idle、没有更新按钮可点。下次：① 等后台检查（默认每 10 分钟 ± 抖动）或别点原生菜单；侧栏应出现带下载图标的更新按钮（`button[..._indicator][aria-label][aria-disabled="false"]`），`dshDesktop.updates.status()` 应为 `{phase:'available', version:'<新版>'}`；② 点击该按钮：预期先出现「DSH 更新前预检」弹窗（不直接开始下载），列出目标版本与已启用 / 已关闭风险项；此时 `updates.status()` 应仍是 `available`（未发 `updates-open`）；③ 点「暂不更新」：弹窗消失，`updates.status()` 仍 `available`、无下载进度、主进程日志无 `desktop_upgrade_click`；④ 再点更新按钮 → 弹窗 → 点「仍然更新」：随后才进入宿主原流程（检查 → 下载进度 → 安装前原生确认），看宿主更新日志 `desktop_upgrade_click`、下载进度与最终安装确认。

## 更新与填补（0.5.0）

体检只回答「变了什么、还活着吗」；这两条回答「过期了怎么办、坏了没人管怎么办」。**三道闸，缺一不动手**：

1. **上游比对**（`src/upstream.js`）：读 `node_modules/<name>/package.json` 的**实际版本**，与上游最新版比——npm registry 看 `dist-tags.latest` 与 `time[latest]`，`github:` 看默认分支 `pushed_at` 与那个分支的 `version`；**查不到就是 `unknown`，绝不当作已最新**。
2. **下载预审**（`src/tarball.js` + `src/review.js`）：把目标版本 tgz 下下来**在内存里**解包 → 入口在不在、`dsh.bundle.patch` 在不在、文件数 ≤ 5000 / 解包 ≤ 32 MiB、**新增外呼域名 > 0 就拒绝**、体积 > 当前 5 倍且 > 2 MiB 拒绝；`preinstall` / `install` / `postinstall` 只记录不拦。
3. **升级与复核**（`src/host.js` + `src/update.js`）：只走宿主 `pluginManager.updateBundle(name, version)`——它自己查 registry、自己判 DSH 兼容性、HMR 下先卸旧再装新、装失败自动把旧版装回来；装完复核入口与探针，仍坏就 `removeBundle` + `installBundle(<name>@<旧版>, { saveExact: true, enabled })` 回滚。**它本身不写版本豁免、不改声明**（临时放行只在「版本适配」这一段做，见上一节）。

`github:` 源与本地 tgz **不走**这条路（宿主 `updateRefusal` 只收 registry 源）→ 只报「有更新，需人工 / 交由会话处理」。

**自建填补**（`src/replace.js`，判据在 `src/decide.js`）：本地**已损坏**（包目录 / 入口 / patch / 探针任一失败）**且** 上游最新版发布距今 ≥ 7 天（查不到发布时间也算「无人可等」）→ 起一个新会话：取上游开源代码 → 按本插件 vendor 进 `plugins/<name>/` → 改到能在这台机器上跑 → `pnpm run check` + `pnpm run test` → **由人验收后**才装进 profile。许可证只收 MIT / Apache-2.0 / BSD / ISC；GPL / AGPL / 无许可证 → 拒绝并报人工。

有界：每轮最多升 `maxUpdates`（默认 3）个、最多起 `maxReplacements`（默认 1）个会话；某包失败后 `retryAfterDays`（默认 7）天内不再碰；连续失败 3 次整个调度暂停（沿用原有机制）。

## 怎么用

```text
guard_check(action="status")                       # 看当前频率、上次结果、要不要跑
guard_check(action="run")                          # 立刻跑一次（起会话→检查→归档）
guard_check(action="set", mode="weekly", weekday=1, hour=9)
guard_check(action="set", mode="off")              # 关掉
guard_check(action="set", repoPath="D:\\...\\deep-seek-harness-plug-in")
guard_check(action="mismatch")                      # 只读：版本不符合当前 DSH 的已装插件列表
guard_check(action="mismatch_enable", name="<包名>")  # 手动启用：精确版本豁免 + 加回启用清单
guard_check(action="mismatch_disable", name="<包名>") # 手动关闭：停用 + 撤销豁免
guard_check(action="preflight", targetVersion="0.4.0-rc.1") # 只读：更新前预检（同弹窗里的结论）
```

频率档位：`off` / `boot`（每次开机一次）/ `daily`（每天 `hour` 点）/ `weekly`（每周 `weekday` 的 `hour` 点）。

设置落在 `<DSH_HOME>/guard-check/settings.json`，**不开界面的前提下也能改**；profile 的 `config` 只当兜底默认值（改它要重载插件）。
更新与填补的 7 项同样落在这个文件里，工具（`guard_check(action="set")`）与设置页都能改：

| 键 | 默认 | 含义 |
| :--- | :--- | :--- |
| `autoUpdate` | `true` | 有新版就自动升（先下载预审，预审不过不装） |
| `updateScope` | `'any'` | 允许自动升到哪一档。**默认 `any`：不装就只会越拖越远**；仍受下载预审、宿主兼容性、装后复核与回滚约束。想保守可改 `minor`（0.x 的次版本按大改算） |
| `staleDays` | `7` | 包坏了之后，作者多少天没发布才算"无人维护" |
| `autoReplace` | `true` | 无人维护且结构损坏时，起会话自建填补 |
| `maxUpdates` / `maxReplacements` | `3` / `1` | 每轮名额 |
| `retryAfterDays` | `7` | 同包失败/被拒后不再碰的天数 |
| `skipPackages` | `[]` | 永不自动更新的包（只报有新版本） |
| `autoAdaptCompat` | `true` | DSH 升版后是否自动把自己维护的（`link:` 本机源码）插件 peer 范围并进当前运行时；第三方一律只报告 |
| `maxAdapts` | `10` | 每轮最多适配几个插件 |
| `allowedHosts` | `{}` | `{ "<包名>": ["host", ...] }`：**已人工审过**的外呼域名，升级时不再重复拦。用它放行"许可证/文档链接"这类假阳性，或确实需要的新供应商端点 |

## 边界（别把它当安全证明）

- 检查发生在**代码已经执行过之后**：抓得住「功能坏了」，抓不住「第一次加载就上传了数据」。
- **预审是静态启发式**：抓不住运行时才拼出来的域名，也抓不住「一加载就上传」；它挡的是「明显不对」，不是「精心伪装」。
- **`github:` 源不自动更新**：宿主升级通道只接受 registry 源，这条路只报人工。
- **0.5.0 的自动更新与自建填补未真机触发过**：只做过真实 profile 的上游比对 + 下载预审 dry-run 与假宿主单测。第一次真实自动更新发生在重启后的第一轮，按 `maxUpdates` 限量、默认只装语义化兼容的版本；想全自动（含大版本）把 `updateScope` 改成 `any`。
- **结构坏 ≠ 运行时坏**：端口不通、状态文件缺失只报告，不触发自建填补；包目录不存在只报"先装回来"。
- **版本适配只改版本声明，不改代码**：适配后能"被加载"，不代表一定"跑得通"——真正的验证是重启后探针与出错日志；探针失败仍会照常报出来。
- 归档是**从工作区分组里隐藏**，会话文件仍在磁盘上；要真删是另一件事。
- 自动起的会话会真跑一轮模型，产生 token 消耗：命令行部分不花 token，模型只做「读结果写结论」。

## 来源

