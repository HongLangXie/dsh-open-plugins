# delegate

**多子任务三档：默认 / 加速 / 加急**——**默认档什么都不做**：**不强调**派不派子智能体（模型自己判断；插件不催，也不因为没拆而拒绝工具），也不探目录、不发提示段。会话头部按钮点一下进一档，或按 `Ctrl+Alt+M` 循环、`Ctrl+Alt+1/2/3` 直选。<br>**加速**：判为该拆时至少派 **2** 个（一般 2–3 片），判据 200 文件 / 2 分钟 / 24 次调用；**加急**：判据全部更早（**100 文件 / 1 分钟 / 12 次调用**）、至少派 **3** 个（一般 3–6 片）。数量不固定——插件只卡下限，派几片按任务实际情况定。<br>**档位按会话独立**：A 会话切档不影响 B 会话，改一个不会全局都变。<br>⚠️ **默认档不等于禁止**：它只是不加推力，模型觉得该并行时照样会派。

> 本文件是该插件目录的**索引**：只记录本目录有什么，外加来源声明。

## 状态

**0.5.3：真机 A/B 验过（见下面「真机验证」）**，同时修两处：① `sessionIdOf` **优先读 `agent.id`**（现宿主 `Agent` 是极简 `{id, session…}`，旧写法只认 `session.id`，形变时会把档位读成 off）；② 档位文件**按 mtime 自动重读**——手改/外部改立刻生效，不再需要重载插件。**0.5.2：取 `connection` 改成 `ctx.connection`**、删掉标题栏那颗按钮。**0.5.0/0.4.x：三档、默认档、绿黄红、插件自有日志**。<br>
宿主半边的改动只走 `tools.guard()` 与 agent 作用域的 `systemPrompt.section()`，两者在当前宿主上都在（`ToolGuard = (exec) => string | undefined`、`agent/created` 仍是 serial 事件）；界面半边走 `conversation.session.header.utilities` 槽位（`props.sessionId` 天然按会话）与 `api/delegate.mode` 路由。<br>
**没有真机验证之前不要相信"能用"**：拒读、写锁出口、并行度下限、按钮与快捷键的日夜表现都要在装进 profile 之后实测（见下面「怎么看它做了什么」）。

> 第一版是"顶层会话一律拿掉 `edit`/`write`"，被使用者否掉：**读一个文件本来就该自己干**。
> 现在改成按**机械信号**判"该拆"——规模（工作区文件数）、时长（单轮已跑多久）、次数（单轮多少次工具调用），外加并行度（这一轮已派几个），**全都不问模型**。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。**`dsh.bundle.patch` 是它能不能生效的开关** |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行） |
| `index.js` | 宿主半边入口：`agent/created` 装闸门（**await Fiber**）、`agent/disposed` 卸、`session/event` 的 `turn/start` 重算规模；创建会话档位存储并注册 `api/delegate.mode` 路由（没有 `connection` 就安静跳过） |
| `client.js` | 客户端半边：**只有一个按钮**——输入框工具行左侧（`conversation.input.left`，**常驻，空白新会话也有**，所以新任务开始前就能定档）；点一下进一档，`Ctrl+Alt+M` 循环 + `Ctrl+Alt+1/2/3` 直选（找不到"主视图会话"时不响应，绝不改错会话） |
| `src/settings.js` | 配置与默认值 + **三档口径**（`LEVEL_PRESETS`：加速 200/8/2、加急 100/5/3）、每档一份静态解释段（不许占位符）；**逃生舱清单** `ESCAPE_TOOLS` / `OBSERVE_TOOLS` / `ALWAYS_ALLOW_TOOLS` |
| `src/session-mode.js` | **会话档位的存储**：`<DSH_HOME>/delegate/sessions.json`，**只记非关闭的会话**（没记录=关、坏文件=关、文件不存在=关；旧 `{on:true}` 按加速读），原子写（唯一临时名 + `EPERM/EBUSY/EACCES` 重试） |
| `src/mode-routes.js` | 档位的宿主端路由：`GET api/delegate.mode?sessionId=…` / `POST api/delegate.mode`（`level` 三选一，旧 `on` 兼容）；`connection` 是**软依赖** |
| `src/scale.js` | **规模探针**：数工作区文件数（跳依赖/产物目录、有上限、按 cwd 缓存），绝不抛 |
| `src/policy.js` | **决策**：默认档直接放行；加速/加急各用自己的阈值判小/大、写拦截（含独立出口）、读预算（只拒一次）、拒绝上限；**派活类先于一切拒绝分支放行** |
| `src/scope.js` | 顶层 vs 子智能体判据（`origin` / `delegationDepth`）；档位查哪个会话（`modeKeyOf`：子智能体跟父会话） |
| `src/guard.js` | 把 `tools.guard()` 与**静态解释段**装进 agent 作用域（段文本只看**会话档位**：关闭空串、加速/加急各一份）；失败只 warn；**绝不调用 `tools.restrict()`** |
| `src/file-log.js` | **插件自有日志**（`<DSH_HOME>/delegate/delegate.log`，有界、绝不抛）：落"插件已加载 / 路由已注册 / 会话切了哪一档"三类事实 |
| `test/delegate.test.mjs`、`test/delegate.long.test.mjs`、`test/delegate.escape.test.mjs`、`test/delegate.mode.test.mjs` | 合计 **64 条**：小活不碰、大活拦截、长活（时长 / 次数两条）硬拒、派活后放开、并行度下限、写锁出口、读预算只拒一次、懒建状态与空闲开新轮、探针、安装与接线、解释段静态；**三档**（默认档、A/B 隔离、坏文件按默认、有界淘汰、旧 `on` 兼容、默认档不拒写不探目录、加急更早触发、档位文案各一份且稳定、路由 GET/POST/400、`apply` 必须等 `connection` 就绪再注册、文件日志有界且不抛）；**逃生舱** |
| `README.md` | 本文件 |

## 它做什么、不做什么

**做**：

- 每轮开头（`turn/start`）用**机械信号**判一次"该拆"，阈值**按档取**：加速档 = 200 文件 / 120 秒 / 24 次调用；加急档 = **100 文件 / 60 秒 / 12 次调用**——**任一命中**即为"该拆"；默认档不判；
- **懒建状态**：`turn/start` 没触发的会话（IM、远程工作区等）在第一次工具调用时也会建状态、顺手探一次规模——照样被管；
- 小活短时（三条都不命中）：**不拦不改**（工具照常、什么都不做，等于没有插件的约束力）；但解释段**照样常驻**——它只随配置变（`notice: false` 才整段不注册），不随这一轮是大活还是小活变；
- 该拆且**一次没派**：`edit`/`write` 在调用点被拒；自己连读超过 `readBudget`（默认 8）、或长活判据到点，下一次 `read`/`grep`/`glob` 被**硬拒一次**，理由带具体数字（多少文件、已跑多久、几次调用）；
- **并行度下限**：已经派了但**少于该档下限**（加速 2 / 加急 3）还继续自己读 → 读类再**硬拒一次**，要求补齐并发度；一次 `workflow` 按该档下限计入（批量编排也算并行）。上不封顶：派几片由模型按任务定；
- **派够该档下限之后**读才彻底放开；改文件仍禁；
- 每轮最多拒 `maxDenials`（默认 3）次，到顶放行——不锁死会话；
- **写锁有独立出口**：`edit`/`write` 的拒绝**单独计数**（`writeDenials`，**不占用**读的 `maxDenials` 额度），到 `maxWriteDenials`（默认 **8**）次就放行——以前写锁是**永久**拒绝，这一轮再也改不了文件；
- **读预算只拒一次**：大工程里超 `readBudget` 只拒**一次**（`budgetDenialShown`），之后回落到普通规则，不把拒绝额度吃光——额度留给长活与并行度两条更该说话的判据；`reads` 只统计**成功**的读（被拒的不算，理由里的"N 个"不会虚增）；
- **懒建会话空闲开新轮**：拿不到 `turn/start` 的会话（IM / 远程工作区）空闲超过 `lazyTurnGapMs`（默认 10 分钟）就按"新的一轮"重置计数——不再"拒 3 次后终身放行"；解释段是静态文案、本来不带任何时长或次数，所以也不会出现"本轮已跑 1440 分 0 秒"这种假数字。
- **解释段是静态文案**：它进 **system prompt**，prompt caching 要求前缀**逐字节相同**——所以 `noticeText` 里**不许放随轮次变化的数字**（已跑多久 / 几次调用 / 已派几个 / 文件数），也不做任何占位符替换。本轮的这些数字只写进**拒绝理由**（`writeReason` / `longReason` / `readReason` / `batchReason`）——那是 tool result，在对话尾部，不参与前缀。

**不做**：

- 不动子智能体（它们必须能改文件、能自由读）；
- 不隐藏工具 schema（用 `guard` 而非 `restrict`），所以模型看到的工具清单不变；
- **永远不拒绝 `subagent` / `subagent_fork` / `workflow` 与只读的 `subagent_status_*`**；
- 不管 `pwsh`：`Set-Content` 仍能写文件，这是**已知的让步**，靠常驻的解释段约束；
- 不写文件、不改配置、不碰会话内容。

## 委派死锁与逃生舱（2026-10-30 真机事故）

事故：启用本插件并重启后，主智能体一次失去整批**宿主核心工具**（`read` / `write` /
`edit` / `pwsh` / `grep` / `glob` / `todo_write` / `skill` / `present` /
`plugin_manager` / `cordis_inspect_*` / `subagent` / `subagent_fork` / `workflow`），
调用一律 `Error: unknown tool`；既不能自己改文件，也不能派子智能体，会话只能空转。

审计结论（证据，也不调用
`tools.restrict()`**；事故里丢掉的正好是宿主 `cordis` 预设挂载的那批工具，第三方插件
工具全在——那是**宿主预设组装**层面的问题，不是本插件的 deny 名单。旧 0.1.0 曾用
`restrict({ deny: ['edit','write'] })`，也只会藏这两个名字，造不出这种整面消失。

本插件能做、也必须守住的是**逃生舱**：

- `subagent` / `subagent_fork` 在 `policy.decide()` 里**先于所有拒绝分支**放行；
  删掉这条，大活里主智能体既不能改文件也不能派人 = **死锁**；
- 只读的 `subagent_status_list` / `subagent_status_ledger` 也永远放行，但**不计入**
  `dispatched`（"看一眼"不能凑并行度）；
- **禁止重新引入 `tools.restrict()`**：它会把工具从模型视图里隐藏，guard 救不回来；
  `test/delegate.escape.test.mjs` 会扫描源码，出现就红。

## 三档（0.4.x，默认档什么都不做）

需求（2026-11-16）：子智能体的数量不固定，按档次分为关闭、加速、加急三档……根据实际情况安排子智能体；交互上类似便捷插入关键词，使用者的体感就是按键选档次。

| 档 | 判据 | 并行度下限 | 一般几片 |
| :--- | :--- | ---: | :--- |
| `off` 默认（**默认档**） | 不判、不探目录、不发解释段；**不禁止**派子智能体（只是不强调） | — | — |
| `speed` 加速 | 200 文件 / 120 秒 / 24 次调用 | **2** | 2–3 |
| `rush` 加急 | **100 文件 / 60 秒 / 12 次调用** | **3** | 3–6 |

| 事项 | 怎么做的 |
| :--- | :--- |
| 真相放哪 | `<DSH_HOME>/delegate/sessions.json`，**只记非关闭的会话**：`{ version, updatedAt, sessions: { "<sessionId>": { level: "speed"\|"rush", at } } }`。没记录=关、文件不存在=关、文件坏了=关（默认关是**存储结构**，不是一条要同步的配置）；旧 `{ on: true }` 按加速读 |
| 怎么切 | ① 输入框工具行左侧的按钮（`多子任务 · 默认/加速/加急`，**绿 / 黄 / 红**三色，常驻）点一下进一档；② `Ctrl+Alt+M` 循环；③ `Ctrl+Alt+1/2/3` 直选。都走 `api/delegate.mode`（服务端注册 `/api/delegate.mode`，**前导斜杠不能漏**；服务从 **`ctx.connection` 属性**取，不能只靠 `ctx.get`） |
| 按会话隔离 | 键就是 `sessionId`；槽位 `conversation.session.header.utilities` 的 `props.sessionId` 决定按钮看哪一条，快捷键取"主视图里的会话"（`retainedBy.mainView > 0`），取不到就**不响应** |
| 默认档 | `policy.decide` 直接放行（不计数、不判规模/时长）、`turn/start` 不探目录、解释段是空串（宿主过滤掉）——**等于插件不存在**（但**不禁止**模型自己派子智能体） |
| 子智能体 | 查**父会话**的档（`scope.modeKeyOf`）：父子解释段必须逐字节相同，否则子级请求前缀全 miss |
| 缓存代价 | 每档一份静态文案，只在切档那一刻变一次，所以前缀缓存最多失效一次，可接受 |

## 配置（都可省，默认值写在插件里）

| 字段 | 默认 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | **后悔药**（整插件卸载级关闭；日常开关用会话级那个，不要用这个） |
| `modesFile` | `<DSH_HOME>/delegate/sessions.json` | 会话开关文件的位置（测试/换机器用） |
| `mode` | `adaptive` | `adaptive` 按机械信号判（规模 / 时长 / 次数，外加并行度）；`always` 每轮禁改文件，**不设读预算**（这不等于"不限读"：长活到点那一次拒读仍照常生效） |
| `presets.speed.*` | `bigFileCount 200` / `readBudget 8` / `longRunMs 120000` / `longCalls 24` / `minSubagents 2` / `minBatchDenials 1` | **加速档**的阈值与下限。0.2.x 的扁平字段（`bigFileCount` 等）仍然认，只对加速档生效 |
| `presets.rush.*` | `bigFileCount 100` / `readBudget 5` / `longRunMs 60000` / `longCalls 12` / `minSubagents 3` / `minBatchDenials 1` | **加急档**：判据全部更早、下限更高 |
| `writeLockOnLong` | `true` | 长活是否也禁改文件；`false` = 长活只放开读、不禁写 |
| `maxDenials` | `3` | 读类一轮最多拒几次（防死锁）；写拒绝另计 |
| `maxWriteDenials` | `8` | **写锁独立出口**：`edit`/`write` 的拒绝单独计数（不占读的额度），到 8 次就放行 |
| `lazyTurnGapMs` | `600000` | 懒建会话（没有 `turn/start`）空闲多久（毫秒）算"新的一轮"；`0` = 关掉 |
| `probeMaxEntries` | `20000` | 探针遍历上限 |
| `probeTtlMs` | `60000` | 探测缓存时长 |
| `skipSubagents` | `true` | 别关 |
| `notice` | `true` | 是否注册解释段（0.2.2 起**常驻**：`false` 才整段不注册，不再按"小活"关掉） |
| `noticeOrder` | `11` | 解释段在 system prompt 里的位置 |
| `noticeText` | 内置 | 解释段正文：**必须是静态模板，不得含占位符**，也不许写随轮次变化的数字（它在 system prompt 里，一变就打断后面所有前缀缓存） |

## 真机验证（2026-11-17，两个测试会话实测）

同一批动作在两个会话里各跑一次（都是"自己动手、不派子智能体"、12 次 `read` + 1 次 `edit`）：

| 档 | 系统提示里的段 | 12 次 `read` | `edit` |
| :--- | :--- | :--- | :--- |
| **加急** | `## 多子任务模式（本会话档次：加急）`（含「≥3 个」「一般 3–6 片」） | **2 次被拒**（第 6 次撞读预算、第 11 次撞长活） | **被拒**（理由带 898 文件 / 53 秒 / 15 次调用） |
| **默认** | 「（本会话的多子任务档位是「默认」…不强调…）」 | **12/12 成功，0 拒绝** | 未被拒 |

拒绝理由原文（加急档实测）：

```
停一下：本轮你已经自己连读了 5 个文件，而这个工作区有 898 个文件（这一档阈值 100），并且你还没派过人。
已跑 31 秒。read 这次被拒了。别一个一个读——把剩下的拆成 3–6 片，在同一条消息里并发 ≥3 个 subagent…
```

**边界**：加急档下那个会话用 `pwsh` 的 `Set-Content` 照样写得进文件——闸门只管 `edit`/`write`，这是已知边界。

## 怎么看它做了什么

- **插件自己的日志** `<DSH_HOME>/delegate/delegate.log`（追加写、256 KiB 上限、超了清空）：宿主 `ctx.logger` 在桌面版只进控制台，用户看不到，所以关键事实落这个文件——
  - `插件已加载（三档 off/speed/rush，默认 off）`：装上了；
  - `路由已注册 /api/delegate.mode（GET/POST）`：界面开关的通道挂上了（**没有这一行就是路由没挂，点了必然没反应**）；
  - `会话 <id> → speed|rush|off`：谁切了哪一档（点击真的到了宿主并写盘）。
- 宿主日志（info）启动时三行点名三档口径与档位文件：`delegate: 已启用（**三档 off / speed(加速) / rush(加急)，默认 off**…）` + 两行阈值；
- 每次切档有一行：`delegate: 会话 <id> 的多子任务档次 → speed|rush|off`；
- 宿主日志（info）每次判定为"该拆"时有一行（`turn/start` 就够大时打一次，长活判据到点时再打一次）：`delegate: 会话判定为"该拆"（档次 加速；N 个文件 / 阈值 200；已跑 2 分 13 秒；N 次工具调用；已派 M 个，目标 ≥2）`（时长按 `2 分 13 秒` / `48 秒` 渲染；懒建会话的时长从上次活动算起，不会累加成"1440 分 0 秒"）；
- 拒绝的理由是**模型可见**的（就是它看到的那段文字），所以在会话里能直接看到它为什么被拦；
- 工具清单**不变**（本插件不隐藏 schema），所以别去 `tools` 数组里找差异。

## 来源

本插件为原创实现，**未复制任何外部代码**。

写法上参考了宿主自带 `dsh-tool-subagent` 的「`agent/created` → `agent.ctx.inject([...])` → 作用域内注册」模式（复制思路，未复制代码），以及「失败只 warn、绝不抛」纪律。
