# im-frontdesk — IM 前台系统提示词 + 硬闸门

给**来自 IM 渠道的会话**做两件事：注入一段系统提示词，把主智能体变成"前台"（**先回执 → 复杂活派子智能体 → 自己只负责响应用户**）；
再加一道**硬闸门**——每轮最多拒前 **2 次**工具调用，逼模型先给用户回一句话再干活。
非 IM 会话、子智能体一律不管。零依赖、只读（不写文件、不改配置）。

## 这个目录有什么

| 文件 | 作用 |
| :--- | :--- |
| `package.json` | 包名 `dsh-plugin-im-frontdesk`，`dsh.bundle.patch` 指向 `cordis.patch.yml` |
| `cordis.patch.yml` | 装配补丁：插一行 loader（`id: im-frontdesk`） |
| `index.js` | 入口：读取配置 → 建正文读取器 → `ctx.effect(...)` 里注册系统提示词段 + 接上硬闸门的三个会话事件 |
| `src/settings.js` | `normalizeSettings(config)`：默认值、非法值回退、`<DSH_HOME>` 解析 |
| `src/instructions.js` | `createInstructionsReader`（同步读 + mtime 缓存，永不抛）、`normalizeText`、`createSectionText`、内置兜底正文 |
| `src/detect.js` | `isImSession(context)` / `isDelegated(context)`：只读上下文，不抛 |
| `src/gate.js` | `createGate({ logger })`：硬闸门的**全部状态与判据**（每会话的 `turnKey` / `denied` / `spoken`），导出 `MAX_DENIALS_PER_TURN = 2` 与 `DENY_REASON` |
| `test/frontdesk.test.mjs` | 17 条 `node:test` 用例（提示词段 / 正文读取 / 配置） |
| `test/gate.test.mjs` | 24 条 `node:test` 用例（硬闸门 + `apply` 接线） |

## 硬闸门（这一版新增）

**为什么要它**：系统提示词只能提高概率。真机上模型读了提示词，仍然连续调工具、**60 秒不说话**——
用户那边就是一片空白。所以把"先回一句"做成机械判据：

- 每轮**最多拒 2 次**工具调用（`MAX_DENIALS_PER_TURN`），第 3 次起一律放行；
- 拒的时候把一句**模型可见**的理由返回给它：`IM 渠道：先给用户回一句（1–2 句，说明你理解的任务和准备怎么做），再调用工具。`；
- 一旦本轮出现过**带 text 的 `assistant/message`**（`content` 里的 `type === 'text'` 且非空），整轮立刻放行，剩下的额度不再用；
- 计数器按会话隔离，`turn/start` 清零；没有 `turn/start` 的**冷恢复**会话由 `user/message` 兜底清零（同一轮内不重复清零）。

实现要点：闸门装在**每个 agent 自己的作用域**里（`agent.ctx.inject(['tools'], scoped => scoped.tools.guard(fn))`），
所以 `agent/created` 是串行事件、注入的 Fiber 必须 `await`；`agent/disposed` 释放；`session/event` 只喂 `turn/start` /
`user/message` / `assistant/message` 三种，其余直接忽略。

**不锁死**：到顶即放行、判不了就放行、`decide` 与 `onEvent` 内部一律 `try/catch`，拿不到 `agent.ctx` /
`tools.guard` 只 `warn` 一行。闸门坏了最坏结果是"这一轮没拦住"，绝不是"会话干不了活"。

## 配置项（profile 里这一行的 `config`）

| 键 | 默认 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 只有显式 `false` 才关闭（提示词段与硬闸门一起关） |
| `order` | `20` | 段序：紧跟人设（0）与常设指令（10），在工具指导（1000）之前；非法值回退 20 |
| `maxChars` | `6000` | 正文上限，超出截断并留一行说明；非正数回退 6000 |
| `instructionsFile` | `''` | 空 = `<DSH_HOME>/im-frontdesk/instructions.md`；非空按 `path.resolve` |

`DSH_HOME` 取 `process.env.DSH_HOME`，缺省 `~/.dsh`。**硬闸门没有配置项**：上限固定 2 次，
写死是刻意的——它是一条兜底硬线，不是可调的风格旋钮。

## 边界（它不做什么）

- **只读盘**：不写文件、不改配置；唯一的副作用是"拒一次工具调用"。
- **只对 IM 顶层生效**：会话头 `id` 以 `im:` 开头（先 `session.id`，再 `session.header.id`）；
  `header.origin === 'subagent'` 或 `header.delegationDepth > 0` 的一律不装、不拒。
- **永不抛**：`text(context)` 在每次组装请求时**同步**调用；`decide(exec)` 在每次工具调用时同步调用。
  两者都 `try/catch`，装配期异常只 `warn` 一行。
- **不碰工具白名单**：不做 `tools.restrict`，只做调用点拒绝，所以工具列表/可用性对模型没有变化。
- 空正文文件 = 使用者主动关闭**提示词段**（返回 `''`，不用内置正文顶上）；硬闸门仍按上面的规则生效。

## 装配（改 profile 由使用者操作，本目录不代做）

```yaml
# 新增一行 loader（不要写成 `- id:`，那是覆盖已有条目）
- insert:
    - id: im-frontdesk
      name: dsh-plugin-im-frontdesk
      config:
        order: 20
        maxChars: 6000
```

也可以直接装本目录（`private: true`，按需在 profile 的依赖里指向该目录），无需任何运行时依赖。

## 怎么验证

```powershell
cd <本目录>
node --test test/*.test.mjs   # 41 条全过即合格
```

改正文不用动代码：写 `<DSH_HOME>/im-frontdesk/instructions.md`，下次组装自动生效（按 mtime 缓存）。
真机上看闸门：IM 会话里模型若先连调工具，宿主日志/会话记录里会出现两次工具错误，理由就是上面那句中文。
