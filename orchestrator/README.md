# dsh-plugin-orchestrator（会话编排）

把宿主本来就有的「列工作区 / 列会话 / 建会话 / 给会话发消息」接成 agent 工具，让一个会话能跨工作区干活：**看、建、续**。

## 这个插件是什么

会话与工作区是绑定的：在 A 工作区开的对话，没法直接去 B 工作区读文件、跑命令——工具的相对路径、项目规范、能看到的文件，都是按这个会话的 `cwd` 解释的。所以"帮另一个工作区干活"不存在"放开权限"这条路，只有"**在那边有一个会话**，由它自己干"。

而宿主本来就有这些能力：`workspaceController.follow()` 列工作区、`sessionController.list()` 列会话、`sessionController.create()` 建会话、`sessionController.resolveAgent()` + `agents.resume()` 拿到会话并投递消息——只是没暴露成工具。

这个插件只做**接线**：把上面这些服务包装成 5 个工具，参数收窄、错误说明白。它不自己实现会话、不自己起进程、不碰 `<DSH_HOME>` 磁盘，也不读写会话日志。

## 五个工具

| 工具 | 一句话 | 参数 |
| :--- | :--- | :--- |
| `session_workspaces` | 列出宿主里注册的工作区：路径、标题、会话数、正在运行的会话数 | 无（`properties: {}`） |
| `session_list` | 列会话清单，可按工作区与运行状态筛选；用来拿 `sessionId` | `workspace`（可选，路径 / id / 标题，能唯一匹配即可）、`status`（可选，`running` / `idle`）、`limit`（可选，1–50，默认 20）、`includeSubagents`（可选，默认 `false`，子智能体会话默认不列） |
| `session_create` | 在指定工作区新开一个会话，并把首条任务立刻投递进去 | `workspace`（**必填**）、`prompt`（**必填**）、`agentPreset`（可选，新会话用哪套预设） |
| `session_send` | 把一条消息投递给一个已存在的会话（跨会话指挥、唤醒冷会话） | `sessionId`（**必填**）、`prompt`（**必填**）、`queue`（可选，默认 `false`；目标在跑时是否排队） |
| `session_continue` | 让一个已存在的会话继续干活（默认发「继续」） | `sessionId`（**必填**）、`text`（可选，默认「继续」） |

补充：

- 五个参数对象都是 `additionalProperties: false`——多给字段会被拒。
- `prompt` / `text` 都会先 `trim()`，为空直接拒；`prompt` 上限 **20000** 字符（默认值，可在配置里改）。
- 输出统一是 `{ ok, summary, details }`：`summary` 给人看，`details` 是机器可读的细节（`sessionId`、`workspacePath`、`running`、`resumed`、`delivered`、`attached` 等）。
- 工具名与参数以 `src/tools.js` 的注册为准（本表就是照着它写的）。

## 怎么用

### 例子 1：去插件工作区开个会话，把 X 修了

> 去插件工作区开个会话，把 X 修了。

agent 先 `session_workspaces` 看清有哪些工作区（拿到 id/路径/标题都行，匹配对三者都认），再 `session_create`：

```text
session_create
  workspace: <工作区绝对路径>
  prompt:    在当前目录下补齐 src/tools.js，写完跑一次 node --check
```

返回新会话的 `sessionId` 与 `workspacePath`、`delivered: true`；之后要追问就 `session_send`，要盯进度就 `session_list`。

### 例子 2：看看现在哪些会话在跑，停住的叫它继续

> 看看现在哪些会话在跑；那个停住的，叫它继续。

先 `session_workspaces` 拿到总量与每个工作区的会话数/在跑数，再 `session_list`（`status: running`）拿具体行：`sessionId`、`shortId`、标题、工作区路径、`running`。要推动某个停住的会话：

```text
session_continue
  sessionId: session-0ebb5fdf…
```

默认发「继续」；要带别的话就给它 `text`，或者改走 `session_send`（那条还多一个 `queue`）。

## 边界

- **只走宿主服务。** 列工作区、列会话、建会话、投递消息，全部经 `workspaceController` / `sessionController` / `agents`（`src/state.js` 里按名字 `ctx.get` 取，取不到就如实报 `no-service`）；插件不自己起进程、不自己解析会话。
- **不读写会话日志。** 不打开 `<DSH_HOME>/sessions` 下的任何文件，不解析 JSONL/zstd，不写投影缓存。
- **注入必须带 `message.id`。** 否则**整份会话会判损坏、历史打不开**（2026-10-15 真机事故）。实现上每条消息的 `id` 由 `buildUserMessage()` 用 `randomUUID()` 现生成。
- **子智能体不能 `session_create`。** 用 `isSubagentSession()` 判调用方，直接返回 `code: subagent-caller`（防止无限递归开新会话），请在顶层会话里调用；`session_send` / `session_continue` 若目标本身是子智能体会话，也不去驱动它（`code: target-subagent`）。
- **running 默认不排队。** 目标会话正在运行时默认不插队，直接返回 `code: target-running`；要排队得显式传 `queue: true`（`session_continue` 不收这个参数，固定不排队）。另外一律不给「当前这个会话」自己投递（`code: self-target`，会绕乱这一轮）。
- **有界。** 一次调用最多建 1 个会话；`session_list` 的 `limit` 上限 50；`prompt` 上限 20000 字符。
- **无定时器。** 不轮询、不后台循环、不缓存；每次调用都是一次同步的服务调用。

## 本目录文件

| 文件 | 作用 |
| :--- | :--- |
| `package.json` | 插件清单：包名 `dsh-plugin-orchestrator`，`dsh.bundle.patch` 指向 `cordis.patch.yml` |
| `cordis.patch.yml` | 装配补丁：把 `dsh-plugin-orchestrator` 插到 `orchestrator` 这个 id 上 |
| `index.js` | 入口：声明 `inject = ['tools']`，把 `defaultLimit` / `maxLimit` / `maxPromptChars` 收窄后交给 `src/tools.js` |
| `src/model.js` | 纯函数层：工作区匹配、会话行归一化、投递模式判断、`message.id` 生成、短 id；不碰宿主服务、不做 IO，可直接单测 |
| `src/state.js` | 宿主服务访问层：按名字取 `workspaceController` / `sessionController` / `agents`，拿不到就抛带 `code` 的普通 Error；单测时塞个假 `ctx` 就能跑 |
| `src/tools.js` | 5 个工具的实现：参数校验、按需组合，结果统一包成 `{ ok, summary, details }`，异常自己兜住不抛给宿主 |
| `test/` | 单元测试：用假 `ctx` 注入服务，不连真宿主 |
| `README.md` | 本文件 |

## 来源

原创：从零写的接线层，未复制任何外部项目的代码。`workspaceController` / `sessionController` / `agents.resume` 是宿主自身的公开能力，本插件只在**调用侧**使用，不改宿主，也不把宿主代码复制进本插件。
