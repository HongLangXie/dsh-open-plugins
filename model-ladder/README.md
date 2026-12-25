# model-ladder

**子智能体按任务难度自动选模型**：机械/简单/常规/复杂都先走**不花现金的渠道**（按可用性
`codearts → trae → buddy`，同款 DeepSeek V4.1 Flash），**真正的疑难原样继承主智能体**（不升档、不为"更强"多付钱）；
**顶层会话的模型一律不动**。

## 状态

- 版本 `0.2.3`；零依赖、免构建（只用 Node 内置能力）。`0.2.3` 只做文件拆分（**行为与对外 API 未变**），
  实现按职责分散在 `src/` 下，`index.js` 只剩注册与装配。
- 测试见 `test/`，**106 条全过**（`node --test`）；`pnpm run check` **22 个插件 0 错 0 警**（`model-ladder` 通过）。
- **已装进 desktop profile**（`dependencies` 里有 `dsh-plugin-model-ladder`、`dsh.profile.bundles` 里也有它——
  本会话系统提示词里那段「子智能体模型阶梯」就是它注入的）；**逐档真机验收仍未做**（见「已知边界」）。

## 它解决什么

需求是：**优先使用最新版 DeepSeek Flash；没有时使用便宜或免费的，不使用贵的。**

**疑难档故意不动路由**：使用者要求疑难问题与主智能体用同一个模型，而不是上升使用更高模型作为子智能体。
所以 `hard` 不覆盖 provider/model/effort、原样继承——不为了"更强"多付钱。

贵模型被派去"改个变量名"，钱白花；免费模型被派去"跨三个子系统找根因"，会一本正经地给错答案。
所以这里不靠自觉、也不问模型"你觉得这活难吗"——**判据是机械的**：

- 任务文本的字符数；
- 关键词命中（机械类 / 复杂类）；
- 已经发生的工具调用次数（只上调档位）。

## 五档阶梯（默认值）

| 档 | 判据 | provider / model | reasoningEffort | 价格（输入/输出，$/百万 token） |
| :--- | :--- | :--- | :--- | :--- |
| `mechanical` | 单文件 ≤20 行、批量改名/格式化、纯配置键值 | 候选链 `codearts → trae → buddy`（兜底 `trae`） / `deepseek-v4.1-flash` | — | 0 / 0（渠道额度） |
| `simple` | 1–2 文件 ≤100 行、读单文件写摘要 | 候选链同上 / `deepseek-v4.1-flash` | — | 0 / 0（渠道额度） |
| `normal` | 3–10 文件、跨 2 个模块、要写测试 | 候选链同上（兜底 `commandcode`）/ `deepseek-v4.1-flash` | — | 0 / 0 或 0.15 / 0.60 |
| `complex` | >10 文件、跨模块重构、协议/并发/状态机 | 同上，但 `high` **只发给声明支持它的渠道** → 默认命中 `buddy` | `high`（不支持的路由**不发**，见下节） | 0 / 0 |
| `hard` | 跨 3+ 子系统根因、安全审计、>128k 一次读全 | — | — | **继承主智能体（不覆盖路由）** |

`deepseek-v4-pro` **不再是任何默认档**，只留在价格表里（0.66 / 1.98），供手动把某一档指过去时参考。

`trae` 是使用者**已登录的 TRAE 渠道**：签到积分 **+100/天**，额度到期 **2026-11-04**，所以机械/简单两档不花现金。
另外两家已接入渠道（`codearts` / `buddy`）同样提供 `deepseek-v4.1-flash`，想换见下面「换成别的渠道」。

两条**价格**闸门，任一不过就不用这一档（回落到 `fallbackTier`，默认 `normal`）：

1. **白名单**：模型的 `provider/model` 必须在 `prices` 里有价格（价格未知 = 不放行）；
2. **价格**：`max(input, output)` 不超过 `denyAbove`（默认 2.0 美元/百万 token）。

> 闸门只作用于**真的会覆盖路由的档**；`hard` 不覆盖，因此不过闸门（也不会因为价格被回落）。

## `reasoningEffort` 只发给声明支持的渠道（0.2.2）

`complex` 档要 `high`，但**不是每条路由都支持它**：把不支持的档位发出去，轻则被上游静默忽略
（工具输出就成了假话："这次带 high"其实没带），重则被当成非法请求**拒掉**——本插件的铁律是
"最坏情况什么都不改"，不能因为一个可选字段让请求失败。所以规矩是：**只发给声明支持它的路由；没声明就不发。**

声明表是 `efforts`（键同 `prices`：`provider/model`，逐条覆盖默认值，**没登记 = 没声明支持**；
**不是**第三道价格闸门——它不影响某一档能不能用）：

| 路由 | 声明支持 | 依据（读适配器源码，2026-10-23） |
| :--- | :--- | :--- |
| `codearts` / `deepseek-v4.1-flash` | `on` / `off` | 适配器只对 `off` 做事，low/medium/high 被静默忽略 |
| `buddy` / `deepseek-v4.1-flash` | `low` / `high` / `max` | 产品兜底目录的 `reasoningEfforts` |
| `commandcode` / `deepseek/deepseek-v4.1-flash` | `off` / `low` / `high` / `max` | provider 自己的 `KNOWN_EFFORTS` |
| `trae` / `deepseek-v4.1-flash` | **未声明**（适配器盲转发 `reasoning_effort`，不校验） | 要放行请在 `efforts` 里显式写一行 |

两条落地规则：

1. **要求 effort 时候选链先挑"声明支持它"的渠道**：所以默认配置下复杂档命中 `buddy`（三条渠道里唯一声明
   `high` 的），`high` 真的发出去；`codearts` / `trae` 被跳过，理由写进 `reason` 与工具输出。常规档不要求
   effort，优先级一点没变（仍是 `codearts` 最省在前，不会被这个字段改写）。
2. **一条支持的都没有 → 路由照旧，只是不发 effort**，并把"哪条路由不声明支持"写进 `effortNote` / `reason`。
   工具里的 `reasoningEffort` 一列显示的是**实际会发出去**的值（不发就是 `null`）。

```jsonc
{ "efforts": { "trae/deepseek-v4.1-flash": ["low", "high", "max"] } }
```

## 候选全不可用时的理由（0.2.2）

"候选链没有可用渠道"单看没用——分不清是没接、被禁、过期还是刚失败过。逐条原因一路带到
`reason` / `gateReason` / 工具输出：`decision.skippedChannels` 给**全量**，`reason` 里最多列 4 条
（`describeSkipped` 的上限，别把工具输出撑爆）。

```text
机械 档：候选链没有可用渠道：codearts：额度已过期、trae：未接入，回落到兜底 provider trae（签到积分）…
机械 档：候选链命中 buddy（跳过：codearts：未声明支持 reasoningEffort high、trae：未声明支持 reasoningEffort high）…
```

> **`deepseek-v4.1-flash-free` 不可用**（网关回 "free tier can only be used from within OpenCode"）；
> **`our-free-model` / `kilo-auto/free` 也不可用**：不是渠道不行，是 **Kilo 匿名池**有 128 个工具的上限，
> 而 DSH 会发 159 个 → `CLIENT_ERROR` 400，实测 5/5 失败。两者都不在默认阶梯、也不在默认白名单里。

> **这不代表"免费 DeepSeek 不可用"**：已接入的三个渠道（`trae` / `codearts` / `buddy`）**都有
> `deepseek-v4.1-flash`，都可用**，机械/简单档走的就是它们中的一个。

## 换成别的渠道（同款 4.1 Flash）

阶梯里每一档其实只是 `provider` + `model` 两个字符串。**已接入的三个渠道都有 `deepseek-v4.1-flash`**，
所以换渠道只换这两项，判定阈值与关键词一个字都不用动。

| 渠道 | `provider` | `model` | 什么时候用它 |
| :--- | :--- | :--- | :--- |
| `trae`（默认） | `trae` | `deepseek-v4.1-flash` | 机械/简单档默认：签到积分 +100/天，不烧现金；额度到期 2026-11-04 |
| `codearts` | `codearts` | `deepseek-v4.1-flash` | **benefit 每日免费额度（不烧积分）= 最省**；代价：access token 每天要刷新 |
| `buddy` | `buddy` | `deepseek-v4.1-flash` | **有效期最长（到 2026-11-18）**，1M ctx / 128k 输出，effort 档位 low/high/max：备份用 |

在 profile 里写差异即可（默认定值在 `src/settings.js`）：

```jsonc
{
  "ladder": {
    "mechanical": { "provider": "codearts", "model": "deepseek-v4.1-flash" },
    "simple":     { "provider": "codearts", "model": "deepseek-v4.1-flash" }
  }
}
```

> **换 `provider` 等于换了一个价格键**：闸门按 `provider/model` 查 `prices`，没这行就是"价格未知" →
> 被拒并悄悄回落到 `fallbackTier`（默认 `normal`）。所以换渠道时**同一个提交里补上 `prices` 一行**，
> 例如 `"codearts/deepseek-v4.1-flash": { "input": 0, "output": 0 }`。

> `our-free-model` / `kilo-auto/free` **不进这张表**：它不可用，理由见上一节（Kilo 匿名池 128 工具上限）。

## 判定规则（`src/classify.js`，纯函数）

输入 `{ text, toolCalls }`，输出 `{ tier, reason, chars, toolCalls, mechanicalHits, complexHits }`。
**理由是要给模型看的**，所以每条都说清"凭什么"。

阈值（都可配）：

| 配置项 | 默认 | 含义 |
| :--- | :--- | :--- |
| `simpleMaxChars` | 200 | ≤ 它 → `simple` |
| `complexMinChars` | 1200 | ≥ 它 → `complex` |
| `hardMinChars` | 4000 | ≥ 它 → `hard`（一次要读全） |
| `hardMinKeywords` | 2 | 命中这么多个复杂关键词 → `hard` |
| `complexToolCalls` | 24 | 调用了这么多次工具 → 至少 `complex` |
| `hardToolCalls` | 60 | 调用了这么多次工具 → `hard` |
| `mechanicalKeywords` | `改名 / 格式化 / 缩进 / 批量 / 重命名 / 加注释` | 机械类 |
| `complexKeywords` | `重构 / 架构 / 设计 / 并发 / 竞态 / 迁移 / 审计 / 安全 / 协议 / 性能` | 复杂类 |

判定的**次序**（冲突时的设计决定）：

1. 空文本 → `normal`（判不出来别装懂）；
2. 命中 ≥`hardMinKeywords` 个复杂关键词，或字符数 ≥`hardMinChars` → `hard`；
3. 命中机械关键词**且没有**复杂关键词 → `mechanical`（`批量重构` 是重构，不是批量改名）；
4. 命中一个复杂关键词，或字符数 ≥`complexMinChars` → `complex`；
5. 字符数 ≤`simpleMaxChars` → `simple`；其余 → `normal`；
6. 工具调用次数**只上调、不下调**，机械档不吃上调（批量改名一百次也还是机械活）。

## 配置

默认值全在插件里（`src/settings.js`），profile 只写差异；非法值一律回落默认。

```jsonc
{
  "enabled": true,                    // 关掉 = 完全不动请求
  "fallbackTier": "normal",           // 未知 / 被闸门拒时用哪档
  "denyAbove": 2.0,                   // 价格闸门（$/百万 token，取输入输出的较大者）
  "allowUnpriced": false,             // true = 价格未知的模型也放行（默认关：白名单语义）
  "ladder": {                         // 五档 → { provider, model, reasoningEffort, label, inherit }
    "simple": { "provider": "commandcode", "model": "deepseek/deepseek-v4.1-flash" }
  },                                  // 只写要覆盖的档；没写的档用默认
  "prices": {                         // 价格白名单：默认三条打底，这里逐条覆盖/新增
    "my-openai/gpt-x": { "input": 0.1, "output": 0.4 }
  },
  "efforts": {                        // 能力表：某条路由**声明支持**哪些 reasoningEffort（没登记 = 不发，见上节）
    "trae/deepseek-v4.1-flash": ["low", "high", "max"]
  },
  "classify": {                       // 阈值与关键词，见上一节的表
    "simpleMaxChars": 200,
    "mechanicalKeywords": ["改名", "格式化"]
  },
  "notice": true,                     // 是否注入系统提示词段
  "noticeOrder": 12,                  // 段位（紧跟常设指令 10 与 delegate 11 之后）
  "noticeText": "……"                 // 一般不用改；改了要注意必须是静态文案
}
```

**加自家模型必须同时补 `prices` 一行**，否则被闸门当成"价格未知"拒掉、悄悄回落到常规档
（这就是下面「已知边界」里最容易踩的一条）。

`hard` 档默认是 **`inherit: true`**：命中疑难也**原样返回宿主配置**，不改 provider/model/effort。
要让某一档走指定模型，显式写该档的 `provider` / `model`；`deepseek-v4-pro` 已不在任何默认档里，
只在 `prices` 留一行，供这种手动配置时参考（写它之前先想清楚：这正是使用者不要的那条路）。

## 失败处理（最坏情况是"什么都不改"）

- `agent/pre-step` / `agent/request` 两个监听器**全部包 try/catch**：本插件自己出错时放行原配置，绝不抛；
- `agent/request` 里 `next()` 的异常**故意不包**：下游解析失败要原样抛回去，不能被吞成"请求静默用了错配置"；
- 目标档与回落档都被闸门拒 → **保持宿主原配置**（绝不"随便找个便宜的顶上"）；
- 顶层会话（`origin !== 'subagent'` 且 `delegationDepth` 不是正数）**一个字段都不改**；
- 拿不到会话头部 → 当成顶层，不动。

## 只读工具 `model_ladder`

给模型自查、也给人核对。参数 `{ text?, toolCalls? }`，返回：

- 五档表（provider / model / reasoningEffort / 输入与输出价格 / 闸门结论 / 是否被选中）；
- **本次判定结果与理由**；
- `denyAbove` 与 `fallbackTier`。

不传 `text` 时：能拿到**调用者自己的**子任务文本就用它，否则按空文本（→ `normal`）。
工具只读、不发起任何模型请求，也不改任何状态。

## 接线（宿主钩子）

1. **`agent/pre-step`**（waterfall）：子智能体在 `step === 1` 收到的首条 user 消息就是子任务描述，
   按 agent 对象（`WeakMap`）缓存下来。**不能挂在 `agent/created`**——那一刻还没收到消息，判不了难度。
2. **`agent/request`**（waterfall）：先 `await next()` 拿宿主解析出的配置，再在副本上换
   `provider` / `model` / `reasoningEffort`（不要求 effort 时**删掉**继承来的值，否则便宜档还在付 high 的钱）。
   命中 **`hard`（`inherit: true`）时原样返回**——同一个对象、一个字段都不改，等于不参与路由选择。
3. **`systemPrompt.section()`**：注入一段**纯静态**说明（不含数字、不含价格——它进 system prompt，
   前缀必须逐字节稳定；价格也会变）。全局注册，父与子看到的是同一段，不破坏缓存。

工具参数是宿主 `deepFreeze` 的，本插件**不改任何工具参数**，只走请求配置。

## 已知边界（诚实版）

1. **显式指定模型的子智能体会盖住本插件**：宿主 `installModelSelection` 在 `agent/request` 里
   **后**写回选中的 provider/model。若某个子智能体带了显式模型选择（preset / 调用参数），
   最终生效的是它，不是阶梯。本插件不与之争。
2. **provider 不可用时无法提前发现**：`agent/request` 只换配置、不探活。若 `trae` 在某个 profile 里
   没登录（或 `codearts` 的 access token 当天没刷新），子智能体的请求会失败在真正发请求那一步。
   保守做法：把 `ladder.mechanical/simple` 换成 `codearts` / `buddy` 的同一款 Flash，或 `enabled: false`。
3. **只在 `step 1` 记录任务文本**：同一轮里 steer 进来的新任务不会重判（会被当成工具上下文）。
4. **长度判定包含宿主追加的文本**：子智能体首条 user 消息末尾有宿主追加的 "Your parent agent id is …"
   引导语（几十个字符），它会计入字符数。只影响刚好卡在阈值上的边界，不值得为此写死宿主文案。
5. **价格是写在代码里的**：`prices` 会过时。工具返回的价格表是唯一展示面，提示词里不写数字，
   就是为了不让过时价格变成模型读到的假话。
6. **`efforts` 也是手写的静态声明，同样会过时**：某条路由上游新增/去掉了 thinking 档位，这里不会自动知道，
   声明错了就会多发或少发一个 `reasoningEffort`。`trae` 尤其要注意——它的目录里没有 thinking 档位、
   适配器只是**盲转发** `reasoning_effort`，所以本插件默认**不发** effort；要让 `trae` 参与复杂档，
   得显式在 `efforts` 里声明。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明；`dsh.bundle.patch` 是它能不能生效的开关；`files` 含 `src` |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行，`id` = 目录名） |
| `index.js` | 入口：**只做注册与装配**（读配置 → 建运行时 → 挂 effect → 注册工具与提示词段 → 导出） |
| `src/events.js` | 事件接线：缓存子任务文本、换模型、回收、失败拉黑（五条监听 + 一套注销） |
| `src/runtime.js` | 运行时状态：渠道状态读取（`channel-pack/state.json`）、失败拉黑、"本轮用了哪条渠道"的记账 |
| `src/tool.js` | 只读工具 `model_ladder`：schema、返回值装配、纯文本渲染 |
| `src/notice.js` | 静态系统提示词段（全局注册、正文恒定 ⇒ 前缀缓存安全） |
| `src/util.js` | 入口共用小工具：会话 id、路由比较、安全卸载、错误描述 |
| `src/settings.js` | 默认阶梯 / 价格白名单 / **effort 能力表** / 判定阈值 / 静态文案 / 配置归一 |
| `src/classify.js` | 难度判定（纯函数、可解释、可单测） |
| `src/gate.js` | 路由与闸门：价格白名单/上限、候选链挑路、**effort 能力闸门**、单条/单档判定 |
| `src/ladder.js` | 回落决策、`applyChoice` 落地、作用域判定、任务文本缓存；re-export `gate.js` 的闸门函数 |
| `test/classify.test.mjs` | 判定：五档各一例、边界、冲突次序、工具调用上调 |
| `test/ladder.test.mjs` | 配置归一、闸门与回落、`applyChoice`、作用域判定 |
| `test/candidates.test.mjs` | 候选链：按可用性挑渠道、兜底、失败拉黑、复杂档挑支持 `high` 的渠道 |
| `test/effort.test.mjs` | **0.2.2 回归**：effort 只发声明支持的路由 / 候选全不可用时逐条给原因 |
| `test/plugin.test.mjs` | 接线：顶层不动、四档换模型 + 疑难档原样放行（同一对象）、失败放行、工具 schema 与无损序列化、卸载可逆 |
| `src/channels.js` | 渠道可用性：读 `<DSH_HOME>/channel-pack/state.json`，按 `enabled` / `expiresAt` 过滤，候选链取第一个能用的；读不出来当空对象、**绝不抛** |
| `test/channels.test.mjs` | 渠道挑选纯函数：读不出当空、同一 provider 取最晚过期、候选链顺序、10 分钟失败拉黑窗口 |
| `test/channel-wiring.test.mjs` | 候选链**接线**：真的按 state.json 挑渠道、失败后短期拉黑（env → 读盘 → resolveTier → 请求配置） |
| `test/harness.mjs` | 接线测试共用夹具：比真宿主更严格的假 ctx（没 inject 的服务一访问就抛）+ 临时 `DSH_HOME` |
| `README.md` | 本文件 |

## 装进 DSH

1. 把 `plugins/model-ladder/` 装进 profile（包名 `dsh-plugin-model-ladder`）；
2. 确认工具面里能看到 `model_ladder`；
3. 派一个子智能体，调一次 `model_ladder`，核对它落在哪一档；
4. 不生效时先核对"装上了 / 在 bundles 里 / patch 有 insert"这三条，再怀疑代码。

## 来源

本插件为原创实现，未复制外部代码。

（若日后借鉴了外部实现，必须在这里补：来源仓库地址、许可证、复制了哪一部分 —— 见插件根 `README.md` 1.4。）
