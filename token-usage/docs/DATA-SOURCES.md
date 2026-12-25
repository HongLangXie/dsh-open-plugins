# 数据来源：DSH 会话日志里的 token 用量

> 本文是 `` 宿主半边的**事实依据**：字段路径、坑、实测耗时、口径。
> 全部结论都是**在本机真日志上跑出来的**（2026-10-22，437 个日志 / 138.79 MB），不是从源码猜的。
> 改口径先改本文，再改 `src/`。

## 0. 结论速览

| 问题 | 结论 |
| :--- | :--- |
| 真实用量在哪 | 会话日志里的 `assistant/message` 事件，`data.usage` 对象 |
| 一次调用一条？ | 是。**只有** `assistant/message` 带 `data.usage`（全量 15 476 条用量记录，其它事件类型一条都没有） |
| 模型名 | `data.message.source.model`；渠道 `data.message.source.provider` |
| 时间戳 | 事件信封层的 `time`（整数毫秒 epoch），**不在** `data` 里 |
| cacheWrite | 字段不存在。两个 provider 从来没给过 → 一律记 `0` |
| 会不会重复计数 | **会**，两个来源：① 只有一种事件带 usage（这个不用担心）；② seeded/forked 会话把父会话事件复制进自己的日志（必须按 `data.message.id` 去重） |
| 全量扫描多久 | **4.9 秒**（437 文件 / 138.79 MB，逐帧解压 + JSON.parse），所以必须有 `index.json` 缓存 |
| 缓存第二遍 | **98 ms**（437 个文件全部按 `{size, mtimeMs}` 命中，一个都不解析） |

## 1. 会话日志在哪

```text
%DSH_HOME%\sessions\<工作区目录>\<会话目录>\session.v4.jsonl.zstd
```

- 文件名**没有 `.jsonl` 后缀**，整份是 **zstd 压缩**（不是明文 JSONL）。
- `<会话目录>` 有三种写法（实测 437 个里）：
  - `session-<uuid>`（顶层会话，66 个）
  - `<uuid>`（**子智能体**会话，361 个；头部 `delegationDepth = 1`）
  - IM 会话的 id（如 `im:qq_...`，目录名把 `:`/`@` 转义成 `~003A`/`~0040`，4 个）
- **权威会话 id 在文件第一行**，不要在目录名上做假设：

```json
{"type":"session","version":4,"id":"session-4323b4ad-85c8-474e-928c-da5fa9f126cd",
 "createdAt":1792551617359,"cwd":"D:\\work","isSeeded":false,
 "delegationDepth":0,"agentPreset":"cordis"}
```

- `delegationDepth > 0` = 子智能体的会话。`includeSubagentSessions` 就是按它过滤的。
- `isSeeded` / fork 是"跨会话重复"的来源（见第 5 节）。

## 2. 一次模型调用长什么样（精确字段路径）

| 要什么 | 精确路径 | 类型 / 说明 |
| :--- | :--- | :--- |
| 事件类型 | `type` | 字符串，取值 `"assistant/message"` |
| 时间 | `time` | 整数，**毫秒 epoch**（例：`1792556346523` → `2026-10-22T05:39:06.523Z`） |
| 序号 | `seq` | 整数，会话内递增（不是时间，别拿它当时间） |
| 第几轮 / 第几步 | `data.turn` / `data.step` | 整数 |
| 模型 | `data.message.source.model` | 字符串（例：`deepseek/deepseek-v4.1-flash`） |
| 渠道 | `data.message.source.provider` | 字符串（实测：`provider-a` / `provider-b` / `provider-c` / `provider-d`） |
| 去重键 | `data.message.id` | uuid 字符串 |
| 输入 token | `data.usage.inputTokens` | 整数，**未命中缓存**的输入 |
| 输出 token | `data.usage.outputTokens` | 整数（**含** reasoning） |
| 缓存命中 | `data.usage.cacheReadTokens` | 整数 |
| 推理 token | `data.usage.reasoningTokens` | 整数，`outputTokens` 的**子集**，可缺省 |
| 总量（别用） | `data.usage.totalTokens` | 整数，**可选**，实测 12 条没有；口径还不一 → 我们自算 |
| 缓存写入 | `data.usage.cacheWriteTokens` | **全库不存在这个字段** |
| 中断标记 | `data.interrupted: true` | 有它的那一步**没有 usage**（实测 17/15 287） |

### 2.1 真实样例（`content` 与 `stream` 已裁剪，其余原样）

```json
{
  "type": "assistant/message",
  "seq": 17,
  "time": 1792556346523,
  "data": {
    "turn": 1,
    "step": 1,
    "message": {
      "role": "assistant",
      "content": [{ "type": "text", "text": "…（正文省略）…" }],
      "source": {
        "kind": "model",
        "provider": "provider-a",
        "model": "deepseek/deepseek-v4.1-flash",
        "replayState": {
          "response": {
            "protocol": "openai",
            "headers": { "x-trace-id": "8bcc29c6e595fc1641abb046c7ffe073" },
            "responseId": "bb4331d8704e87eba991b9d5861b0ef7"
          }
        }
      },
      "id": "7b9fdac8-359c-46ed-a641-b7f588e53d1c"
    },
    "usage": {
      "inputTokens": 25445,
      "outputTokens": 67,
      "cacheReadTokens": 8192,
      "reasoningTokens": 0,
      "totalTokens": 33704
    }
  },
  "surfaceOp": "append"
}
```

验算：`25445 + 67 + 8192 = 33704` = `totalTokens`，说明 `inputTokens` **不含** `cacheReadTokens`
（两者是相加关系，不是包含关系）。抽 4 条都对得上，所以本插件自算 `total = input + output + cacheRead`。

### 2.2 中断的那一步（没有 usage）

```json
{"type":"assistant/message","seq":525,"time":1792551549367,
 "data":{"turn":1,"step":70,
   "message":{"role":"assistant","content":"…",
     "source":{"kind":"model","provider":"provider-a","model":"deepseek/deepseek-v4.1-flash"},
     "id":"777be256-8ad1-485e-b0e0-fdcbf0d72498"},
   "interrupted":true},"surfaceOp":"append"}
```

→ 跳过。**不许**用"平均一下""按上下文估"去补这些数字（那就不是账单了）。

## 3. 会不会重复计数（坑清单）

1. **同一种事件只有一份 usage**：全量扫描里，带 `data.usage` 的事件**全部**是 `assistant/message`
   （15 476 / 15 476）。`request/header`、`request/context`、`model/selection`、
   `assistant/attempt`、`llm/retry`、`session/title-llm-request`、`turn/end`、
   `session/end-seed`、`subagent/catalog` —— **一条 usage 都没有**。
   所以"每步都带 + 再拿 turn/end 合计一次"这种双重计数**不存在**；
   但也**不能**从上面那些事件里去补数字（它们只有配置，没有用量）。
2. **summary / compaction 不重复计**：本机日志里没有独立的"总结"计费事件；
   压缩后的用量仍然体现在后续 `assistant/message` 里。不要另行累加。
3. **每个 assistant step 都带 usage**：每个 `step/start` ↔ `assistant/message` 基本一对一，
   实测 15 287 条 `assistant/message` 里 15 270 条带 usage，差的 17 条是 `interrupted`。
4. **跨会话必须去重**（见第 5 节）——这是唯一真正会虚高的地方，约 **+2.1%**。
5. **`reasoningTokens` 不能再加到 output 上**：它是 `outputTokens` 的子集。
6. **`totalTokens` 不要当总数**：可选字段，12 条记录没有；口径也不保证与本机一致。

## 4. 最大的坑：多帧 zstd

一份 `session.v4.jsonl.zstd` **不是一帧**，而是**很多帧首尾相接**拼起来的（最大那个文件 1 557 帧）。

```text
zstdDecompressSync(整个文件)      → 只解出第一帧（205 字符），真内容 15 MB 全丢
createZstdDecompress 流式解压      → 同样只解第一帧（实测 205 字符）
逐帧切分再逐帧解压                  → 19 532 031 字符，正确
```

**做法**（`src/collector.js` 的 `decompressSession()`）：

1. 扫 zstd 帧魔数 `28 B5 2F FD` 得到候选边界；
2. 从第一个候选开始，逐段 `zstdDecompressSync(buf.subarray(start, candidate))`；
3. **只有解压成功的候选才被当成新边界**，失败的那个候选直接跳过（开始位置不变）。
   这一点必须有：压缩数据里可能恰好出现那 4 个字节，硬切会切坏。

另一个容易踩的：`zlib.zstdDecompressSync` 在 Node 24 上**没有**"解完所有帧"之类的选项，
别指望加参数解决。

### 4.1 尾部不完整（正在写入）怎么处理

日志是**追加**写的，宿主随时可能在写最后一帧时被读到——**读到半帧是正常现象**，不是坏文件。
所以语义定死为 **「能读多少算多少」+「明确标记截断」**：

- `decompressSession(buffer)` → `{ text, truncated }`（空文件是 `{ text: '', truncated: false }`）；
- `parseSessionBuffer(buffer).stats.truncatedTail` 是布尔；`records` 仍是**完整行**解析出的记录；
- `scanSessionsDetailed()` 把它变成一条 warning：`<rel>: 尾部不完整（正在写入？），已按完整行统计`，
  **该文件的记录保留**（不是跳过）；缓存层靠 `{ ...result }` 把它带进 `index.stats.warnings`。

**两个判据（任一成立即 `truncated: true`）**，为什么必须两个：

1. 解出来的 `text` **最后一行不是合法 JSON**（最后一帧只写了一半）；
2. 最后一帧**「压缩字节 > 0 却解出 0 字节」**。

实测（Node 24.14）：`zstdDecompressSync` 对截断的**小于 128 KB 的帧返回空 Buffer 且不抛错**；
只有 > 128 KB 的多 block 帧才吐回部分文本（1.45 MB 文本的帧被切后给回 1 441 792 字节、末行是半行）。
所以只看第 1 条会漏掉**最常见**的那种截断（小帧被截 → 文本正好停在完整行上，等于"静默少算"换了个样子）。

**为什么不抛错、不整份丢弃**：正在写的会话读到半帧是常态，丢掉整份会让当前会话的数字直接消失；
保留完整行 + 标记截断才是可用行为。只有**一帧都解不出**（真·坏文件）才抛错——坏文件仍要暴露，
"坏文件只记 warning"这条纪律不能被截断语义冲淡。

现状：`collector.js` 491 行（< 600）；`node --test test/collector.test.mjs` = 7/7。

## 5. 第二个坑：跨会话重复（seeded / forked）

seeded 会话和 fork 出来的会话会把父会话的事件**复制**进自己的日志。实测：

```text
用量记录            15 476 条
不同 message.id     15 160 个
重复                 316 条（+2.1%）
```

所以：

- **全局聚合必须按 `data.message.id` 去重**（`collector.dedupeRecords()`，保留扫描顺序第一条）；
- **单会话统计不用去重**（同一会话内部不会重复）；
- 没有 `messageId` 的记录不参与去重（宁可多算，也不悄悄丢）。

复核：本插件全量算出的全局总量 **2 157 613 945** tokens 与另一位实现算出的
**2 125 254 553** tokens 是同一量级（差 1.5%，因为中间又跑了几轮会话），
说明量级与方法都对得上。

## 6. 实测：全量扫描耗时与缓存策略

| 项目 | 实测值（2026-10-22） |
| :--- | :--- |
| 会话日志 | 437 个文件 / **138.79 MB**（压缩态） |
| 解压后文本 | 单文件最大 6.07 MB → 19.5 M 字符 |
| **全量扫描（解压 + 解析）** | **4.9 秒**（多次 3.7 ~ 5.9 秒） |
| 单会话快速路径（`onlySessionId`，最大那个文件） | **249 ms** |
| 缓存命中（全部按 `{size, mtimeMs}` 复用） | **98 ms** |
| `index.json` 体积 | **~1.98 MB**（记录压成数组） |

**缓存策略（一句话）**：按 `{size, mtimeMs}` 判断文件变没变，没变就复用上次解析结果，
只有变了的那一个文件才重新解压解析；缓存写 `<DSH_HOME>/token-usage/index.json`（原子写），
请求永远先返回上一次快照（`stale: true`），重扫在后台做。

配套的两条性能措施：

- **按 mtime 预跳过**：日志只追加写，文件 mtime 不早于里面最后一条事件，
  所以 mtime 早于保留期窗口起点的文件整份跳过；
- **单会话快速路径**：当前会话每 60 秒被问一次，只读它自己那个目录（249 ms），
  绝不重扫全库。

## 7. 口径（数字怎么算）

| 输出字段 | 来源 | 备注 |
| :--- | :--- | :--- |
| `input` | `usage.inputTokens` | 未命中缓存的输入 |
| `output` | `usage.outputTokens` | 含 reasoning |
| `cacheRead` | `usage.cacheReadTokens` | |
| `cacheWrite` | 恒为 `0` | 日志里没有这个字段，不推算 |
| `reasoning` | `usage.reasoningTokens` | 只做参考，**不进任何总数** |
| `total` | `input + output + cacheRead` | 自算，不用 `totalTokens` |
| 分组键 `model` 字段 | `provider + " / " + model` | 两家渠道同名模型，只按 model 分会混成一栏 |
| `global.since` | **实际最早一条记录**的时间 | 不是配置的保留期起点 |

保留期：`retentionMonths`（默认 3，1~3），窗口 = `now - months × 30 天`，
用记录自己的 `time` 过滤，缓存写入时顺手裁剪。

> ⚠️ 一句实话：本机带用量的历史只回溯到 **2026-10-19T07:53:33Z**（更早的会话已被宿主回收）。
> 所以"保留 3 个月"的意思是"以后能留三个月"，**不是**"现在真有三个月数据"。
> 界面上要看真实起点，就读 `global.since`。

## 8. 已知存在、但**这一版没并入**的数据源

| 来源 | 为什么不用 |
| :--- | :--- |
| `%DSH_HOME%\channel-pack\token-ledger.json`（第三方插件按天按模型记的账） | 口径不同（它按"账本"记，我们按真实 `assistant/message` 记），而且只覆盖少数渠道；并进来会与日志里的同一批调用**重复计数** |
| `%DSH_HOME%\logs\**\*.zstd*`（宿主运行日志） | 只有请求元信息，没有 per-call 的 usage；解析成本高、收益低 |
| 宿主 Service `tokenMeter.measure()` / `estimateMessage()` | 那是**上下文估算**，不是计费用量。拿它当账单是错的 |

## 9. 没搞清 / 做不到的地方（如实记）

1. **`cacheWriteTokens` 全库为 0，且字段根本不存在**。契约里保留这一栏，但永远是 0。
   哪天某个 provider 开始给这个字段，`parseSessionText()` 里的 `count(usage.cacheWriteTokens)`
   会自动读到——不需要改结构，但**现在无法验证**这条路径。
2. **"每 60 秒查一次当前会话"**：我在 `index.js` 做的是"单会话快速路径 + `refreshSeconds` 缓存"，
   没有做增量 tail（只读文件新增的帧）。理由是 zstd 没有"从第 N 字节继续解"的公开 API，
   而单会话整份解析实测 249 ms（最大文件），够用。更大的会话（>20 MB）会变慢，
   那时需要改成"按帧偏移记录消费进度"。
3. **事件类型的全貌**：我只按"带 usage"筛过。`assistant/attempt` / `llm/retry` 这类
   重试事件是否会产生**已被计费但没有 usage** 的调用，日志里看不出来（没有对应记录），
   这一块**无法从日志验证**。
4. **准确性只到"日志里写了多少"**：被宿主回收掉的会话、以及本插件装上之前就丢掉的日志，
   永远统计不到。所以全局数字是"**现存日志的**用量"，不是"历史总账"。
