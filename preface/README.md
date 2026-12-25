# preface

**开工前言**：把使用者的常设要求注册成**系统提示词段**，一次配置，所有工作区、所有新会话生效——不用再每开一个会话口述一遍。

## 状态

**0.3.2：常设规则 13 改成「只有确实要产出文档时才落 `10_资料`，没有文档需求就不写」——不再要求每轮都写；`defaults.js` 与活文件同步。** 测试 29 条全过。



**0.3.0：常设指令里的「并行段」按会话**档次**（默认 / 加速 / 加急）裁剪，并且各档措辞不同。** 档次真相在 `delegate` 写的 `<DSH_HOME>/delegate/sessions.json`：**默认档**只留一句"不强调派不派"（**不是禁止**），**加速**带"一般 2–3 片"，**加急**带"一次派够 3–6 片、判据更早"。标记是正文里的 `<!-- delegation:start/end -->`、`<!-- speed:start/end -->`、`<!-- rush:start/end -->`；**没有标记的老正文原样注入**，不会因为这版升级变样。测试 29 条全过。

**已真机验证通过（2026-10-20 那次是"注入通道"的验证，0.2.0 的裁剪还没有真机取样）**：20 条测试全过、`pnpm run check` 0 错、全量 569 条全过。

真机证据（同一个下午、逐帧解会话日志得到，不是推断）：

| 证据 | 事实 |
| :--- | :--- |
| 生效时刻 | 装进 profile 后，本会话的系统提示词快照从 **6849 → 7474** 字符，新快照里含「使用者的常设指令」与正文 |
| **换工作区也生效** | 新会话 `session-0ebb5fdf`（`cwd` = 另一个工作区 `remote-workspaces\wmvewy7glmzf5`、`delegationDepth: 0`）的**第 1 条** `system/message` 长度 **7507**，正文紧跟在部署人设之后、浏览器工具说明之前 |
| **改文件即生效** | 往 `<DSH_HOME>/preface/instructions.md` 加一行自检标记后，该新会话的第 1 条系统提示词里**带着这个标记**；随后删掉标记，下一条快照同步变化——全程**没有重启** |
| 位置 | 段位 `order: 10`：人设前缀（`0`）之后、工具指导（`≥1000`）之前 |

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。**`dsh.bundle.patch` 是它能不能生效的开关** |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行） |
| `index.js` | 宿主半边入口：`inject = ['systemPrompt']`，`apply` 里只做一件事——注册系统提示词段 |
| `src/defaults.js` | **内置兜底正文**（文件不存在时用），内容口径见第三节 |
| `src/settings.js` | 配置与默认值：段名、`order`、`maxChars`、正文默认路径、是否跳过子智能体 |
| `src/instructions.js` | **读正文 + 决定这条请求要不要带 + 按档次裁剪**：同步读 + `mtime` 缓存、BOM/CRLF 规范化、截断、子智能体判据、`applyLevels()`（三段标记）；**所有路径都不抛** |
| `src/session-mode.js` | 会话档次的**只读**视角（同一个 `sessions.json`）：默认档、坏文件按默认、旧的 `{on:true}` 按加速、一次 `statSync` + mtime 缓存；`modeKeyOf` 让子智能体跟父会话走 |
| `src/home.js` | 解析 `$DSH_HOME`（自己一份：插件之间不许互相依赖） |
| `test/preface.test.mjs`、`test/delegation-mode.test.mjs` | 合计 **29 条**：配置、正文读取与缓存、子智能体跳过、`apply` 的注册形状（关闭/加速两条路径）、失败路径；档次读取器与三段标记裁剪（三档各自正文、无标记原样、标记不配对不吞正文、旧格式兼容） |
| `README.md` | 本文件 |

## 它做什么、不做什么

**做**：往每个**顶层会话**的系统提示词里放一段"使用者的常设指令"，正文来自 `<DSH_HOME>/preface/instructions.md`；改这个文件**立即生效**（每次组装求值），不用重启、不用改配置、不用动代码。正文里三对标记——`delegation`（通用并行要求）、`speed`（加速档措辞）、`rush`（加急档措辞）——**跟着会话档次裁剪**：关闭只留一句"不适用"，加速/加急各保留自己那一块。

**不做**（硬边界，第五节）：

- 不往会话里塞消息、不订阅任何会话事件、不碰收件箱——所以**不存在 `followup` 那种"只能进下一轮"的时机问题**；
- 不写任何文件、不改配置、不碰 git；
- **绝不抛**：`section.text()` 抛异常会让系统提示词组装失败，等于打死每个请求；
- 不给子智能体注入（它们没有委派能力，讲了只会制造噪音）；
- 不做工具面限制（"强制派人"是另一件事，见第九节）。

## 配置（都可省，默认值写在插件里）

| 字段 | 默认 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 关掉就什么都不注册 |
| `order` | `10` | 段位：紧跟部署人设（`0`），在任何工具指导（`≥1000`）之前 |
| `maxChars` | `8000` | 正文字符上限；超出截断并留一行说明 |
| `instructionsFile` | `<DSH_HOME>/preface/instructions.md` | 正文来源；相对路径按进程 cwd 解析 |
| `modesFile` | `<DSH_HOME>/delegate/sessions.json` | 会话开关文件（与 `delegate` 同一个）；测试/换机器用 |
| `skipSubagents` | `true` | 子智能体不注入 |

## 怎么用

1. **装进 profile**（`<DSH_HOME>/profiles/<profile>/`）：`dependencies` 加 `dsh-plugin-preface` 指向本目录，`dsh.profile.bundles` 加同名一项。
2. **写正文**（可选）：`<DSH_HOME>/preface/instructions.md`。不写就用内置兜底；写成空文件 = 主动关掉这一段。
3. **验收**：开一个**新会话**，然后

   ```powershell
   node tools/verify-inject.mjs "<新会话的 session.v4.jsonl.zstd>" "使用者的常设指令"
   ```

   退出码 `0` = 正文进了第一次请求（在 `system/message` 里）。判据的由来见第二节与第七节。

## 怎么看它做了什么

- 宿主日志里一行 `preface: 已挂载系统提示词段「preface:standing-orders」…`（info）；
- 正文读取失败时一行 `preface: …`（warn，同一次运行只报一次，避免刷屏）；
- 最硬的证据不在日志里，在会话日志的 `system/message` 里——用上面第 3 步的脚本看。

## 来源

本插件为原创实现，**未复制任何外部代码**。

写法上参考了本插件已被真机验证过的两处做法（复制思路，不引用文件——插件之间不许互相依赖）：

- `plugins/charter/src/home.js`：`$DSH_HOME` 解析与"读不到就放行"；
- `plugins/charter/index.js`：`ctx.effect` 包裹注册、软取服务后判空、日志失败不影响会话。

宿主侧的依据（`@deepseek-ai/dsh-system-prompt` 的 `section()` 与 `assemble()`、`dsh-persona` 的注册写法）记在第四节。
