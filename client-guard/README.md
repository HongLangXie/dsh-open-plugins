# client-guard

**写盘前拦住非法 `client.js`**，并**禁止会话让渲染器重载/导航**：半成品到不了磁盘、HMR 拉不到、boot 清单也不会被 reload 用过期的 rev 打穿。

## 为什么做这个（0.1.0：半成品写入）

安全机制有两半，本插件补的是**第一半**：

| 半 | 插件 | 干什么 |
| :--- | :--- | :--- |
| **防被会话搞崩** | **本插件** | 写盘前验证 client bundle，坏内容直接拒绝；禁止会话让渲染器 reload |
| 防崩溃后开不起来 | `crash-guard` | 崩了以后把 profile 的 bundles 与 patch 接回去 |

原来的"防搞崩"只有 `pnpm run check` 里的 `[client]` 段——**提交时**才跑。
2026-11-24 的真机崩溃证明这不够：

```
10:10:41  会话 session-7dc7dc95 派子智能体「P3 AT 合并与搜索」
10:13:31  它把 plugins/toolbox-panels-sdk/client.js 写到一半
10:14:28  web boot: 2 entries did not activate
          （dsh-plugin-toolbox-console + dsh-plugin-toolbox-panels-sdk）
10:14:36  崩溃保护把 profile 摘成 2 个 bundle、cordis.patch.yml 改名
10:14:45  crash-guard 自愈写回 52 个 bundle
10:14:56  宿主重启，那一轮被判 disposed
```

**闸门一次都没跑过，因为还没提交。** 本插件把同一套判据挪到**写盘那一刻**。

## 为什么连 reload 也拦（0.2.0：渲染器重载）

2026-11-24 又崩两次，机制**不是**半成品：

```
14:59:16/43  会话把 toolbox-serial / toolbox-console 的 client.js 写完（两个都过了全验）
15:00:53     会话用自己写的 CDP 脚本调了 location.reload()
15:00:58     web boot: 2 entries did not activate
             toolbox-serial: bundle script … failed to load   ← <script> 的 error 事件 = 取不到
             toolbox-console: import failed（同一批 combo 被"skipped after an earlier failure"带掉）
```

`bundle script … failed to load` 是 `<script>` 的 **error 事件**，也就是 **HTTP 没取到**，不是语法错。
宿主 `dsh-client-modules` 的注释写得很直白：`mismatched revisions are rejected instead of serving newer bytes`——
渲染器的 boot 清单里每个 bundle 的 `rev` 是**页面加载那一刻**的；之后只要客户端图形重算过
（改了 client.js、装了插件、`crash-guard` 自愈写了 package.json），旧 combo URL 就会 404。

**实测证据（2026-11-24 15:1x，当时活着的页面）**：它**自己的** `__DSH_BOOT__` 里就有 1 条 URL 返回 404
（`@deepseek-ai/dsh-client-ui-directory-picker-native` 那条 combo）。所以"reload 一下看看"是不安全的，
一次 reload 就可能让整批 web boot 失败、把 profile 的插件全摘掉。

**要生效请用 `restart_dsh`（跑完当前回合再重启）或请使用者手动重启**，不要把 reload 当刷新用。

## 它怎么拦

宿主 `@deepseek-ai/dsh-tools` 的 `tools.guard(fn)` 在**工具派发前**同步执行，拿到 `{ name, arguments }`：

1. **写盘闸门（0.1.0）**：`write` / `edit` 落到 client bundle（判据 `exports["./client"]` 指向该文件）时，
   先算出"写完之后文件会是什么"，再用与 `src/client-bundle-stubs.mjs` **同一套 stub** 真跑
   `load()` + `factory()` + `apply()`，过不了就拒绝这次写入。
2. **重载闸门（0.2.0）**：
   - `write` / `edit` 一个**可执行脚本**（`.js/.mjs/.ps1/.sh/.py/...`），正文里同时出现
     "会让渲染器重载/导航的调用"（`location.reload(` / `Page.reload` / `Page.navigate` / `history.go(0)`）
     与"确实在驱动 DSH 渲染器"的标记（`cdp-port.txt` / `webSocketDebuggerUrl` / `Runtime.evaluate` /
     `dsh-app://` / `__DSH_BOOT__` / 独立的 `dsh` 字样）→ 拒绝；
   - `pwsh` / `bash` 命令里直接出现这些重载调用 → 拒绝。
   文档（`.md`）里提到这些字样**不拦**。
3. **shell 写 client.js**：`pwsh`/`bash` 用 `Set-Content` 一类动词直写 `client.js` 也拦（那条路绕过写盘校验）。

## 边界（诚实写下来）

| 边界 | 为什么 |
| :--- | :--- |
| **只拦 client bundle** | 判据是 `exports["./client"]` 指向这个文件；普通源码、文档、测试一律不碰（`plugins/youdao/src/client.js` 是服务端模块，不会被误拦） |
| **拿不准就放行** | `old_string` 找不到、`replace_all` 有歧义、读不到当前文件——工具自己会报错，闸门不抢它的活 |
| **内部错误一律放行** | 闸门绝不能把工具调用搞崩（与 `delegate` 同一条原则），只记一笔日志 |
| **`apply()` 的异步失败判不了** | 同步闸门等不了 Promise；这类错误仍由提交前的 `check` 兜住 |
| **跨 bundle 的顶层 `const` 撞名判不出来** | 单文件校验看不到别的 bundle；由提交前的拼接编译兜住 |
| **stub 拿不到时降级为"只查语法"** | 仍能拦住"文件写了一半"；状态工具会如实报 `mode: syntax-only` |
| **重载闸门看的是"文本签名"** | 换个写法（把 `reload` 拼字符串、用别的 CDP 客户端）就绕得过去；它挡的是"顺手 reload 一下"这类最常见的动作，不是恶意绕过 |

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。**`dsh.bundle.patch` 是它能不能生效的开关** |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行） |
| `index.js` | 宿主半边入口：载入 stub、挂 `tools.guard`、注册只读状态工具 |
| `src/bundle.js` | 认 client bundle（`exports["./client"]` 判据 + package.json 缓存） |
| `src/validate.js` | 同步校验：语法 → 求值 → `load()` → `factory()` → `inject` → `apply()` |
| `src/decide.js` | **纯判定**：一次工具调用 → 放行 / 拒绝（不碰宿主、可单测） |
| `test/client-guard.test.mjs` | `node --test`：34 条，覆盖认包、算内容、四类失败、边界、降级与重载闸门 |
| `README.md` | 本文件 |

## 工具

| 工具 | 作用 |
| :--- | :--- |
| `client_guard_status` | 只读：闸门是"全验"还是"降级"、拦过几次、最近一次拒绝的理由、日志路径 |

日志落在 `<DSH_HOME>/client-guard/guard.log`（超过 256 KB 轮转成 `.1`）。

## 验证

```powershell
cd plugins/client-guard; node --test test/client-guard.test.mjs
```

真机端到端（**在 `%TEMP%` 造一个不在 bundles 里的 client bundle**，所以就算闸门失效也不会崩 DSH）：

1. 造 `%TEMP%\cg-probe\package.json`（`dsh.client` + `exports["./client"]`）与 `client.js`（好内容）；
2. 用 `write` 工具往那个 `client.js` 写半成品 → 应被拒绝，理由里带 `语法编译`；
3. 写完整内容 → 应放行；
4. `client_guard_status` 里 `denied` 加 1、`mode: full`。

## 来源

本插件为原创实现，未复制外部代码。判据与 stub 复用本插件自带的 `src/client-bundle-stubs.mjs`
与 `src/client-bundle-stubs.mjs`（同一作者、同一仓库）。
