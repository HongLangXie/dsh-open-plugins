# web-search-deepseek-account

把 DSH 的 `web_search` 交给 **DeepSeek 的 `deepseek-flash`**，并支持两种后端、按配置顺序回退：

| 后端 | 谁在搜索 | 需要的凭据 | 说明 |
| :--- | :--- | :--- | :--- |
| `native` | DeepSeek 官方 API 的服务端 `web_search` 工具（模型真联网） | DeepSeek 账号令牌，或 `DEEPSEEK_API_KEY` | **只有官方 API 提供这个能力**；第三方网关不执行这个工具 |
| `commandcode` | Command Code 订阅的 `/alpha/web-search` 检索接口（不过模型） | `COMMANDCODE_API_KEY` | 用你买的套餐额度；实测可用 |

默认顺序 `native → commandcode`：原生搜索优先，失败（网络不通、额度、端点拒绝）自动退到订阅检索接口；
**两边都失败才报错，并把每条后端的原因一起列出来**，不会静默换成别的东西。

> 已实测的事实（2026-11-17）：
> - commandcode 的 Anthropic 面**拒绝 DeepSeek 模型**：`Model "deepseek/deepseek-v4.1-flash" is not supported on this endpoint. Use /provider/v1/chat/completions for OpenAI and OSS models.` —— 所以那条路做不了模型原生搜索；
> - opendesign（`https://amr-link.open-design.ai/v1`）是 OpenAI 兼容面，**没有任何搜索接口**；
> - commandcode `/alpha/web-search` 用你的 key 实测 HTTP 200、返回 3 条结果。

> 结论：**联网搜索是平台能力，不是模型自带能力**——"4.1 flash 都自带搜索"这个前提不成立。

> **名字为什么这么长**：宿主自带的 `@deepseek-ai/dsh-web-search-deepseek` 在本 profile 里的 loader 行 id
> 就是 `web-search-deepseek`。插件 id 撞车时 `insert` 挂不上，症状是 `web_search` 报
> `configured web provider "…" is not registered`——所以本插件叫 `-account` 结尾。

## 它解决什么问题

DSH 自带 `web_search`（宿主 `@deepseek-ai/dsh-web`），搜索后端由 `web.searchProvider` 选。本机原来选的是
`commandcode`（Command Code 的 `/alpha/web-search`，纯检索接口，不过模型）。

宿主**也**自带 `@deepseek-ai/dsh-web-search-deepseek`（DeepSeek Messages 原生搜索），但它的 `ready()`
只在**聊天路由 = `deepseek-account`** 时才认账号令牌，否则要求另一个 `DEEPSEEK_API_KEY`。
于是"聊天走网关、搜索走 DeepSeek 账号"这种组合下，它会报告未就绪，`web_search` 被撤下。

本插件自己注册一个搜索提供方，**直接用 `ctx.deepseekAccount` 解析令牌**，并用**可配置的后端列表**决定由谁执行搜索：
原生 `web_search`（官方 API）与套餐检索接口（Command Code）按顺序尝试，任一成功即返回。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。**`dsh.bundle.patch` 是它能不能生效的开关** |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行） |
| `index.js` | 宿主半边入口：注册搜索提供方 `deepseek-flash-search`（多后端）+ 只读工具 `web_search_deepseek_status` |
| `src/provider.js` | 原生后端：Messages 请求构造、凭据解析、结果解析、超时与错误码 |
| `src/backends.js` | 后端列表与回退：`native` / `commandcode` 两条实现、顺序执行、失败留痕 |
| `test/` | 39 条离线单测（假 fetch、假 ctx，按做成"会抛错"的） |
| `README.md` | 本文件 |

## 配置（都可省，默认值在插件里）

| 字段 | 默认值 | 含义 |
| :--- | :--- | :--- |
| `baseURL` | `https://api.deepseek.com/anthropic/v1` | Anthropic 兼容基址，追加 `/messages` |
| `model` | `deepseek-flash` | DeepSeek 官方端点只认 `deepseek-flash` / `deepseek-v4-pro`（传 `deepseek-v4.1-flash` 会 400） |
| `maxUses` | `5` | 一次请求最多触发几次服务端搜索 |
| `maxTokens` | `4096` | 生成上限（只要结果块，不需要长回答） |
| `timeoutMs` | `30000` | 单次搜索超时 |
| `apiKeyEnv` | `DEEPSEEK_API_KEY` | 账号令牌不可用时的兜底凭据引用 |
| `backends` | `["native","commandcode"]` | 后端回退顺序；只写想用的那几条，例如 `["commandcode"]` 表示只用套餐检索接口 |
| `commandcodeBaseURL` | `https://api.commandcode.ai` | Command Code 的 API 根（检索路由挂在它下面） |
| `commandcodeKeyEnv` | `COMMANDCODE_API_KEY` | 套餐凭据的引用名 |
| `retryDelayMs` | `300` | 传输层失败（TLS 重置 / 连接被断）重试一次前的等待；HTTP 错误状态**不重试** |
| `apiKey` | （空） | 兜底凭据的字面值（不推荐，优先用凭据引用） |

**要让它真的被选中**，profile 侧还需要两件事（见第五节）：

1. `web.searchProvider: deepseek-flash-search`；
2. 把 `dsh-commandcode-goat` 的 `webSearch` 关掉——它开着时会主动把搜索提供方抢回 `commandcode`。

## 怎么确认它在工作

```text
web_search_deepseek_status   → 本上下文配置指向 / 模型 / 端点 / 凭据可解析（只读，不发请求）
web_search 一次               → 真正的端到端证据；来源里的 `page_age`、`site_name` 是 DeepSeek 的特征
```

### 为什么"状态说是我、web_search 却报别的提供方"

实测出现过：`web_search_deepseek_status` 报本插件，紧跟着 `web_search` 报
`configured web provider "commandcode" is registered but unavailable`。两个事实拼起来才是答案：

1. seam 的 `config.searchProvider` **只有 `get`、没有 `set`**（`typeof ….set === "undefined"` 实测），
   所以**插件改不了选择**——选择由 profile 的 patch 图层决定，插件只能如实报告；
2. 插件看到的 `ctx.web` 与模型工具用的 `ctx.web` **不是同一个实例**：工具跑在会话/智能体那一层的 fork 里，
   它带着**会话组合时**的配置快照。

所以判据是：状态工具显示本插件而 `web_search` 报别人 = **那一层 fork 还是旧配置**。修法只有一条：
把 profile 的 `web.searchProvider` 写对（本机已是 `deepseek-flash-search`），然后**重启宿主**让各层按新配置重建。
插件不写别人的配置。

## 可控性：怎么限制、怎么关掉

| 想要 | 怎么做 |
| :--- | :--- |
| 这一次别联网 | 直接说"别联网 / 不用搜"；`web_search` 只是模型可选调用的工具，没有后台自动搜索（本会话实测：750 次工具调用里 `web_search` 32 次，全部是显式发起） |
| 彻底去掉 `web_search` | profile 里给 `@deepseek-ai/dsh-tool-web` 配 `search: false`（`web_fetch` 同理用 `fetch: false`）；工具 schema 与提示词指引一起消失，模型不会看到它 |
| 只在某些步骤撤下 | 提供方 `ready()` 返回 false 时，`dsh-tool-web` 会对该步骤**撤下** `web_search`（schema 与提示词都不进请求），此时调用会以 `UNKNOWN_TOOL` 失败 |
| 限条数 / 限并发查询 | 宿主 `dsh-tool-web`：`searchMaxResults`（默认 8）、`searchMaxQueries`（默认 4，同一个 `web_search` 最多 4 条查询并发）、`searchSummaryMaxChars`（默认 800）、`searchTimeoutMs`（默认 30s） |
| 限"一次搜索背后的模型往返" | 本插件 `maxUses`（默认 5）= 一次请求最多触发几次服务端搜索；`maxTokens`（默认 4096）限生成；`timeoutMs`（默认 30s） |
| 只用官方原生、不用套餐兜底 | `backends: [native]` |
| 只用套餐检索接口 | `backends: [commandcode]` |
| 彻底关掉本插件 | profile 里禁用 `web-search-deepseek-account`（`plugin_manager set_plugin`），或把 `web.searchProvider` 指向别的提供方 |

**两个不会自己发生的事**（省得再怀疑）：① 没有定时/后台抓取，插件不建任何定时器；② `web_fetch` 从不被自动调用——
本会话 0 次，它只在模型显式要求读某个 URL 时才发生。
## 注意

- **新增了目录或文件，要同步加进 `package.json` 的 `files`**，否则装出来的包里会缺文件，症状是"在我这能跑、在别处不跑"。
- 不要手抄别的插件来改；要新插件就用 `pnpm run new <名字>`。

## 来源

本插件为原创实现，未复制外部代码。宿主侧的提供方契约与 DeepSeek 协议字段来自本机 `resources/app.asar` 里
`@deepseek-ai/dsh-web`、`@deepseek-ai/dsh-web-search-deepseek` 的公开文档与代码（MIT），只借鉴契约，未复制实现。
