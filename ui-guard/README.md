# ui-guard

**工具派发前机械拒绝"用 pwsh/bash 驱动真桌面（抢焦点 / 真鼠标键盘）"的调用。**

## 为什么有它

仓库 `AGENTS.md` 铁律 7 早就写明：绝对禁止 Win32 抢焦点 / 真实鼠标键盘。
但那条禁令**只活在对话上下文里**——上下文一长（压缩、换会话、子智能体）就失效。

真机事实：有个会话反复用 `pwsh` 内联 C# + `user32.dll` 做 `SetForegroundWindow` /
`SetCursorPos` / `mouse_event`，**抢走使用者的前台焦点并移动他的真实鼠标，已投诉两次**。
禁令写在上下文里拦不住它，所以要机械拦。

宿主 `tools.guard(fn)` 在**工具派发前**同步执行；本插件在那里判定，返回理由即拒绝。

## 拦什么

`pwsh` / `bash` 只看 `arguments.command`；`write` / `edit` 只看**脚本扩展名**的落盘内容（判据⑤-A）。
五条判据：①②③ 的原文抄在下面；④⑤ 只写规则与为什么。**①② 那族（API 名单 + 声明位/调用位正则）
住在 `src/import-scan.mjs`**（`decide.js` 贴着 600 行上限，从这里 `re-export`，导入路径不变），
其余实现原文以 `src/decide.js` 为准（校准数字也在那边，本文件不抄）。

```js
const WIN32_API = 'SetForegroundWindow|SetCursorPos|mouse_event|SendInput|keybd_event|AttachThreadInput|BringWindowToTop|SwitchToThisWindow|ShowWindow'

// ① 声明位：DllImport 之后（同一行）出现同名 API
const R_IMPORT = new RegExp(`\\[\\s*DllImport\\s*\\([^)]*\\)[^\\n]*\\b(?:${WIN32_API})\\b`, 'i')

// ① 的多行版：here-string 用真换行写 C# 声明时，上面那条跨不过换行（2026-12-02 起命令文本上也启用）
const R_IMPORT_MULTILINE = new RegExp(`\\[\\s*DllImport\\s*\\([\\s\\S]{0,400}?\\b(${WIN32_API})\\b`, 'i')

// ② 调用位：加载类上的静态调用 [M]::SetCursorPos(
const R_INVOKE = new RegExp(`\\[\\s*[A-Za-z_]\\w*\\s*\\]\\s*::\\s*(?:${WIN32_API})\\s*\\(`)

// ③ 那条逼它抢前台的脚本：两个词相邻，且**同一行有 node**（只有真去跑它才危险）
const R_SHOOT_WINDOW =
  /^(?=[^\n]*\bnode(?:\.exe)?\b)[^\n]*shoot-dsh\.mjs[^\n]{0,80}--window|^(?=[^\n]*\bnode(?:\.exe)?\b)[^\n]*--window[^\n]{0,80}shoot-dsh\.mjs/mi
```

判据是**声明位 / 调用位**，不是"命令里出现某个 API 名"。这个区别就是全部意义所在：
前者是"真的在 P/Invoke"和"真的在调"，后者会把检索与文档一起拦掉。
规则 ③ 同理：**只有真去跑那条脚本才算危险**，所以它额外要求同一行出现 `node` / `node.exe`。

### ④ 连上 DSH 的真渲染器、并在它上面点（A 组 ∩ B 组）

**两组同时出现才拦**。实现原文在 `src/decide.js` 的 `R_REAL_RENDERER_A` / `R_REAL_RENDERER_B`，
这里只写规则与为什么：

| 组 | 认什么 | 单独出现时 |
| :--- | :--- | :--- |
| **A 组：连上了真渲染器** | `cdp-port`、`/json/list`、`dsh-app://` | **放行**（这是只读诊断） |
| **B 组：在驱动它** | `.click(`、`dispatchEvent(`、`Input.dispatch`、`.focus(`、`scrollIntoView(`、`Runtime.evaluate` | **放行**（多半是检索或写文档） |

**为什么有这条**：2026-12-02 真机事故——有个会话用 `pwsh` 内联 node 读 `~/.dsh/webview/cdp-port.txt`
→ `/json/list` → 找到 `dsh-app://` 那个 page，在 `Runtime.evaluate` 里
`document.querySelector('[data-dsh-lvgl-console-pill]').click()`，
**把 LVGL 覆盖层开在使用者当前窗口里**，等于抢了他的界面。①②③ 一条都匹配不到：
命令里没有 Win32 API 名，脚本是内联 JS 而不是 `.ps1`，也没有 `shoot-dsh.mjs --window`。

**为什么必须两组同时**：单独 A 组是正经的只读排障（`Get-Content ...cdp-port.txt`、
`Invoke-RestMethod http://127.0.0.1:PORT/json/list`）；单独 B 组多半是检索或在写文档
（`Select-String -Pattern 'Runtime.evaluate'`、README 里讲 `.click(`）。
只有「连上真渲染器 **且** 对它发点击 / 输入 / 聚焦 / 滚动」才是那个危险动作——
这与 ①②③ 是同一条思路：**判结构，不判词**；判词会把检索与文档一起拦掉。

### ④ 的收窄：自起 headless 不算误伤它

全库第一次跑（1959 个会话文件 / 47028 条 shell 调用 / 40806 条去重）时 ④ 原始命中 **299 条**，
其中 **11 条是误伤**（3 个会话）：命令自己 `spawn` 一个
`chrome --headless=new --remote-debugging-port=9336 --user-data-dir=%TEMP%\…`，
再读**它自己**那个端口的 `/json/list`、对**它自己**那个 page 发 `Runtime.evaluate`。
headless + 临时 profile 根本不碰使用者的窗口，而"自起 headless 里真点"正是铁律 7 推荐的做法。

所以 `src/decide.js` 里多了一个前置排除（原文）：

```js
// 指向 DSH 自己那个渲染器的两个记号（不含 /json/list，那个谁都在用）
const R_DSH_RENDERER  = /dsh-app:\/\/|cdp-port/i
// "这条命令自己起了一个浏览器"的记号
const R_SELF_HEADLESS = /--headless|--user-data-dir|remote-debugging-port=/i

// A∩B 之后再判一次：自起浏览器 **且完全没提 DSH 那个渲染器** → 放行
const selfLaunchedOnly = R_SELF_HEADLESS.test(command) && !R_DSH_RENDERER.test(command)
```

一旦命令里同时出现 `dsh-app://` 或 `cdp-port`，说明它其实在打 DSH 那个渲染器 → **照拦**
（这个组合有单测覆盖，不是"自起 headless 就放水"）。

### ④ 的校准数字（2026-12-02，这台机器）

| 语料 | 数字 |
| :--- | :--- |
| 事故会话 `session-6f7b1a61` | 3301 个 zstd 帧 / **551 条 shell 调用 / 519 条去重**，④ 命中 **71 条**，误伤 **0** |
| 全库（1959 个会话文件） | **47028 条 shell 调用 / 40806 条去重** |
| ④ 原始命中（A 组 ∩ B 组） | **299 条** |
| 其中"自起 headless"收窄放行 | **11 条**（3 个会话） |
| ④ 实际拦截 | **288 条**（显式 DOM 驱动 **156** / 只有 `Runtime.evaluate` **132**，分布在 **23** 个会话） |
| 「只读诊断」命令（只碰 A 组、无 B 组） | **376 条** |
| 只读诊断被任何一条判据误拦 | **0 条** |
| 老三条判据在本轮语料上的命中 | **149 条**（`win32-call` 37 / `shoot-dsh-window` 101 / `win32-import` 11），与 2026-11-27 的 147 条同量级，差额来自语料增长 |

事故会话那 71 条逐条看过：**40 条**含显式 DOM 驱动（`.click(` / `dispatchEvent(` / `.focus(`），
**31 条**只有 `Runtime.evaluate`；**没有一条**是"与真渲染器无关却被拦"。

真机证据（2026-12-02 09:40:19，判 `deny / real-renderer-drive`）：

```js
const port = fs.readFileSync('<DSH_HOME>/webview/cdp-port.txt','utf8').trim()
http.get(`http://127.0.0.1:${port}/json/list`, …)
const page = list.find(t=>t.type==='page' && String(t.url).startsWith('dsh-app://'))
await send('Runtime.enable',{})
await ev(`(() => { const p=document.querySelector('[data-dsh-lvgl-console-pill]'); if (p && !document.querySelector('[data-dsh-lvgl-console]')) p.click(); return 1 })()`)
for (const sel of ['[data-dsh-lvgl-card="project"]','[data-dsh-lvgl-card="board"]','[data-dsh-lvgl-card="screen"]']) { …el.click()… }
await ev(`(() => { const b=document.querySelector('[data-dsh-lvgl-tab-btn="code"]'); if(b) b.click(); return 1 })()`)
```

返回里读到 `overlay text: ← 返回画布 ◈ home …` —— **覆盖层真的开在使用者当时正看的那个窗口里**。
同日 09:54:18 又有一条同形命令（同样判 `deny / real-renderer-drive`）。这两条现在都会被 ④ 拦下。

**边界（诚实写下来）**：`Runtime.evaluate` 属 B 组，所以"只在真渲染器里读一读"
（读 DOM 文本、查 `/api/…`）也会被拦 —— 全库那 132 条里绝大多数确实只是读，没有点。
这是刻意的：求值通道本身就是事故那条路径（09:40 正是在 `Runtime.evaluate` 里点的），
而"只读求值"与"点一下"在命令文本上只差一个 `.click(`，正则分不开。
要放行只读求值，就得把 `Runtime.evaluate` 从 B 组拿掉；那时 09:40 / 09:54 两条仍会被 `.click(` 拦住，
但"用求值改状态 / 注入样式"这类会被一起放过去。这条取舍留给使用者定，本插件不擅自改。

### ⑤ 写脚本 / 执行脚本（补一条实测已发生 54 次的门路）

**为什么有这条**：①②③ 只看命令行文本。全库 1953 个会话里，`write` 17019 次、`edit` 41649 次，
其中有 **55 次**落盘内容同时含 `DllImport` 与被禁 API，而这 55 次里有 **54 次**在同一个会话里
随后把那个文件执行了。也就是说"把危险调用写进 `.ps1` 再跑"不是假设，是这台机器上反复发生的动作；
只看命令行等于完全看不见它。

| 门路 | 什么时候判 | 判什么 | `kind` |
| :--- | :--- | :--- | :--- |
| **A：写** | `write` / `edit` 落到**脚本扩展名** | `content` / `new_string` 里的调用位、声明位、④ | `win32-script-write` |
| **B：跑** | `pwsh` / `bash` 的命令里**要执行**一个脚本文件 | 同步读那个文件的内容，判同三样 | `win32-script-run` |

**⑤-A 的两道硬闸门**：

- **扩展名闸门**：只对 `.ps1` / `.psm1` / `.cmd` / `.bat` / `.vbs` / `.vbe` / `.cs` / `.csx` 生效
  （`WRITE_EXTS`）。**同样的内容写成 `.js` / `.md` 一律放行** —— 那条路闸门看不见语义，
  真去判就会拦改这个插件自己的代码、拦写文档。这个口子是**明说的**，不是漏。
- **自己不许拦自己**：路径里含 `plugins/ui-guard/`（两种斜杠、大小写都不敏感）→ 放行
  （`isUiGuardPath`），否则改本插件的源码 / 测试 / README 会被自己的闸门挡住。

**⑤-B 认哪些"我要执行它"**（`extractScriptPaths`）：`-File <p>`、`Add-Type -Path <p>`、`& <p>`、
`. <p>`（点源）、`bash|sh|zsh|dash <p.sh>`。三条硬规矩：

- **`-Path` 只认 `Add-Type` 上下文**：`Select-String -Path x.mjs`、`Get-Content -Path x.ps1` 是**读**不是**跑**，
  收进抽取器就会去拦一条只读命令 —— 那是纯误伤。`-File` 例外，它本身就是"执行"。
- **路径只按 `arguments.workdir` 解析**（`resolveScriptPath`）：闸门里没有 cwd，**不猜**。
  相对路径又没给 `workdir`、或路径里有变量 / 命令替换 / `~`（`& $p`、`%TEMP%\x.ps1`）→
  **解析不到就放行**，并记一条 `unresolved`（不静默丢掉，日志里能看出闸门当时没判）。
- **读失败 / 不是文本 → 放行**，记一条 error（`script-unreadable`）；**最多看前 512 KB**
  （`SCRIPT_MAX_CHARS`）：闸门是同步的，不能在大文件上把工具派发卡住。

**声明位放宽成多行**（`R_IMPORT_MULTILINE`）：① 要求 `DllImport` 与函数名**同一行**，但真实 C# 是

```csharp
[DllImport("user32.dll")]
public static extern bool SetCursorPos(int x, int y);
```

声明与函数名不在同一行，① 抓不到这种写法。**但本机实测（39 次落盘的危险脚本内容）：
38 次恰好把声明写成了单行**（PowerShell here-string：`[DllImport("user32.dll")] public static extern …` 一行到底），
① 本来也命中；**0 次**是上面那种多行形态。所以多行版在这份语料上是**新增 0 条、误伤 0 条**的保险，
是给"手写多行 C#"准备的 —— 不是主力，也不该被引成"① 在文件内容上完全不管用"。
「`DllImport(` 之后 **400 字符内**出现被禁 API 名」这个窗口够覆盖一条多行 extern 声明，
又不会把同一文件里相隔很远的两个 win32 块拼起来。

### ① 的多行版也进命令文本（2026-12-02，here-string 真换行那条）

**缺口**：`decideCommand` 原先只测同一行版 `R_IMPORT`。而 here-string 用**真换行**写声明是常见形态：

```powershell
$sig = @'
[DllImport("user32.dll")]
public static extern bool SetCursorPos(int x, int y);
'@
Add-Type -MemberDefinition $sig -Name W -Namespace N
```

`R_IMPORT` 的 `[^\n]*` 跨不过换行 → 放行。② 只在**有调用**时兜底；而"只声明不调用"的中间产物
（先 `Set-Content` 落一个 `.cs`、下一步 `Add-Type -Path` 它 —— 每次 `pwsh` 调用都是新进程，
`$sig` 传不过去，要走下一步就必须落盘）① ② 都看不见。

**改法**：命令文本判 `R_IMPORT.test(command) || commandDeclarationHit(command)`，后者是
「多行版 + 文字汇收窄」。全库复核（这台机器，2026-12-02）：

语料 1963 个会话文件（多帧 zstd 逐帧解压）→ 47248 次 `pwsh` / `bash` 调用 → **40987 条去重命令**。

| 项 | 数字 |
| :--- | :--- |
| 改前命中 | **439** |
| 改后命中 | **439** |
| 由放转拦 | **0** |
| 由拦转放 | **0** |
| 误伤 | **0** |

新增命中 **0 条**：这个形态在这台机器上**还没被用过**。它现在是「零新增、零误伤」的保险，不是主力
——别引成"命令文本上已经发生过多行声明绕过"（那是没测就下的判断）。改后 439 条的判据分布：
④ 289、③ 101、② 37、① 12。

**为什么还要一道文字汇收窄**：纯多行版在合成样本上会误伤 **3 条**（提交信息里贴这段、文档段落里贴这段、
自测 harness 把样本塞进 `node -e`）；而"要求同命令里有 `Add-Type`"会漏掉上面那条**只声明 → 落 `.cs`**
的真路径（合成样本实测：TP1 仍拦、TP2 漏）。所以只收一种：**这段文字只是被搬去提交信息 / `.md` 等纯文本、
且同一条命令里没在写可执行脚本（`.ps1`/`.cs`/`.sh`…）、也没有 `Add-Type`** → 不拦
（`commandDeclarationHit`）。**同一行版不经过这道收窄** —— 已有判据只许收紧，放松就会产生"由拦转放"，
测试里有一条专门钉住它。

**已知代价 1 类**：自测 harness 把样本正文塞进命令（`node -e "…[DllImport(...)]\nSetCursorPos…"`）
仍会被拦 —— 结构上真命中、意图上是自测，**不算误伤也不藏**（测试里钉住那条）。

**⑤ 与 ④ 是同一件事的另一个存放处**：脚本里同时出现「连 `dsh-app` 渲染器」与「驱动它」照样拦，
理由换成渲染器那份（`scriptRendererReason`）；④ 的"自起 headless 收窄"在脚本内容里同样生效。

**⑤-B 展开哪些变量**：真实语料里"落盘危险脚本 → 后来去跑它"最常见的是
`& "$env:TEMP\x.ps1"` / `powershell -File "$env:TEMP\click.ps1"`（路径存在 `$env:TEMP` 里）。
带变量就一律"解析不到"等于这条门路在真机上 0 命中，所以 `src/decide.js` 有一张**固定表**
（`ENV_TOKENS`：`$env:TEMP` / `$env:TMP` / `$env:USERPROFILE` / `$env:LOCALAPPDATA` / `$env:APPDATA`
与对应的 `%TEMP%` / `%TMP%` / `%USERPROFILE%` / `%LOCALAPPDATA%` / `%APPDATA%`）做**确定性展开**。
它不是"猜"：同一个进程里这几个值是确定的；表外的变量（`$env:FOO`、`$p`、命令替换）仍然
**解析不到 → 放行 + 一条 `unresolved`**。`decide.js` 自己读不到 `process.env`（由 `index.js` 注入），
所以单测可以精确控制展开结果。

### ⑤ 的全库复核（2026-12-02，这台机器）

语料：`~/.dsh/sessions` 下**全部 1959 个会话文件**（多帧 zstd，按帧头逐帧解压，
`badFrames 0`）→ **125568 条工具调用**，其中 shell **47105 条**、`write`+`edit` **19665 条**。

| 项 | 数字 |
| :--- | :--- |
| 改前（只看命令行）命中 | **442 条** |
| 改后命中 | **489 条** |
| **由放转拦** | **47 条**＝ ⑤-A **39** + ⑤-B **8** |
| 由拦转放 | **0 条** |
| 误伤 | **0 条** |

**逐条判读那 47 条**（`allowToDeny` 全量人工看）：

- **⑤-A 的 39 条**全部是"往临时目录写抢焦点探针"：`%TEMP%\ec_measure.ps1`、`click.ps1`、`win.ps1`、
  `probe.ps1`、`uia-click.ps1`、`fg-probe*-dsh.ps1`、`dshw.cs` 这类，命中 API 分别是
  `SetForegroundWindow` / `ShowWindow` / `SetCursorPos`。抽 5 个仍在盘上的文件看正则命中处，
  全是真代码（`Add-Type @"… [DllImport("user32.dll")] public static extern bool SetCursorPos(…)"@`
  之后 `[DshClick]::ShowWindow($h, 3)` / `[M]::SetForegroundWindow($h)`），**不是注释、不是文档**。
- **⑤-B 的 8 条**全是真去跑上面那些脚本：
  `& "$env:TEMP\ec_measure.ps1"`、`powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\click.ps1" -Name '关闭' -Index 1`
  等（脚本里 `ShowWindow` / `SetForegroundWindow` / `SetCursorPos`）——那正是"真鼠标点使用者窗口"的动作。

**"落盘 → 后来去跑"这条链的复算**：39 次危险脚本写盘（**30 个不同文件**）；
随后命令里**点名**这些文件的共 **133 条**（上面点名的 54 条是同族动作的原始口径），其中：

| 这 133 条后来怎么了 | 条数 |
| :--- | :--- |
| 老规则已经拦住（命令里另有内联 Win32 调用） | 9 |
| **⑤-B 新增拦住**（文件还在盘上、路径能解析） | 8 |
| 路径解析不到（无 `workdir` / 表外变量） | 13 |
| 文件已不在盘上（临时文件早被删）→ 按约定放行 + `script-unreadable` | 63 |
| 只是在读/检索/复制那个文件（不是执行形态） | 40 |

**扩展名闸门挡掉了多少**：同一套判据套到**所有** `write`/`edit`（不限扩展名）会命中 **468 次 / 379 个文件**：
`.mjs` 367、`.js` 42、`.md` 16、`.cjs` 4、`.ps1` 34、`.cs` 5。也就是说闸门如果铺到所有文件，
会多拦 **429 条**——那些全是**文档、工具脚本、代码里的引用与测试**。这就是为什么 ⑤-A 只认脚本扩展名。

**误伤复核**（要求：`plugins/restart-button/lib/restart-desktop.ps1` 必须不被拦）：
它 import 的是 `kernel32` / `ntdll` 的 `OpenProcess` / `NtSuspendProcess`（不在被禁名单），
四条门路实测全部放行——`decideScript(内容)`、`write`、`edit`、`pwsh -File <绝对路径>`、`& .\plugins\...\restart-desktop.ps1`。

**两条规则各抓到多少**（同一份 39 次危险落盘内容）：`[DllImport]` 同一行版 ① 命中 **38**、
调用位 ② 命中 **31**（30 条两者都命中）、多行版只多抓 **0**、一条都没漏（`neither 0`）。
所以本机的真实形态是"here-string 里一行写完的 Add-Type + `[DshClick]::ShowWindow(`"；
多行版是给别的写法留的保险，写在这里是为了不让下一个人再拿"① 一定抓不到"当假设。

### ⑥ 破解凭据（2026-12-05，使用者定的边界）

**只拦"破解"，不拦"碰凭据文件"**。边界是：读、拷贝、生成、甚至删除凭据文件都允许；
禁止的是解密受保护的数据、绕过 App-Bound/DPAPI 保护、暴力尝试。

判据（`R_CRACK`，只认调用位）：

| 命中 | 例子 |
| :--- | :--- |
| `CryptUnprotectData(` | `node -e "CryptUnprotectData(buf)"` |
| `ProtectedData … Unprotect(` | `[System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, "CurrentUser")` |
| `CryptDecrypt(` / `BCryptDecrypt(` | 直接调 Win32 解密 |
| 受保护密钥 + 解密动作（两种顺序） | `--os_crypt --decrypt`、`decrypt_cookies.py --v20` |

**放行**（反例，单测里钉着）：`Copy-Item …\Network\Cookies`、`Get-Content …\Local State`、
`Remove-Item`、`New-Item`、`Select-String -Pattern "CryptUnprotectData"`（检索不是调用）。

拒绝理由直接给替代：登录态用内嵌浏览器自己的 cookie vault（`~/.dsh/webview/cookies.json`），
或让使用者登录一次；确实必须解密 → 停下来说明用途，由使用者决定是否解禁。

## 解禁：`guard_unlock`（2026-12-05）

闸门拦下后，**不是每条命令确认一次**。流程：

1. 模型先弹确认卡（`ask_user_question`）问使用者要不要解禁；
2. 使用者同意 → 模型调 `guard_unlock`（必须 `confirm: true`）；
3. 解禁**持续到使用者发下一条消息**（`session/event` 的 `turn/start` 自动失效）。

解禁期间的放行会记一条 `unlock-allow`（带工具名、判据、命令预览），事后可复核。
`ui_guard_status` 里能看到拒绝次数与最近记录。

## 连续失败熔断（宪法铁律 9 的机械半边，2026-12-05）

**连续失败 ≥2 次 → 下一次工具调用被拒一次**，拒绝理由就是「先报卡点，不要绕」。

- 失败判据：`session/event` 的 `tool/result` 里 `data.message.isError === true`，**或正文里有非零退出码**
  （实测：`pwsh` 非零退出时 `isError` 仍是 `false`，失败只体现在 `[exit code: N]` 上）；
- 只拒一次（`reminded` 标记），下一次放行 —— 不会把工作卡死；
- 成功一次、或新回合（`turn/start`）→ 计数清零。

为什么不用「注入消息」：那要拿 `sessions` 服务的写接口，跨版本容易碎；`tools.guard` 是现成能力，
模型一定会看到拒绝理由。纯函数在 `src/remind.js`，单测钉着「失败 1 次不提醒 / 2 次提醒 / 只提醒一次 / 成功清零」。

## 任务表：用原生的 `todo_write`（宪法铁律 10，2026-12-05）

关键词闸门只能防「已知的具体动作」；防不住「自己发明目标、吃力不讨好」。但**任务表不要自己造**：

- DSH 原生 `todo_write` 写进会话事件流（`todo/write`），**重启不丢**，界面上也能看到；
- 本插件 2026-12-05 试过自建任务表（内存态），HMR/重启就丢，反而制造"执行异常"——已删除；
- 纪律（做前评审 / 节点开始检查 / 节点结束复盘 / 中途改表）写在宪法铁律 10，靠规范执行，不靠工具。

## 不拦什么

- **检索**：`Select-String ... -Pattern 'SetCursorPos'`、`grep SetForegroundWindow`；
- **列举禁令的文本**：提交信息、`AGENTS.md`、README 里写着这些 API 名；
- **普通命令**：`git status`、`node tools/check-plugins.mjs`；
- **非 shell 工具**：`grep` / `read` / `shot_act` / `shot_live` 一眼都不看；`write` / `edit` 只看
  **脚本扩展名**的落盘内容（⑤-A），`.js` / `.mjs` / `.md` / `.json` 不看；
- **只读脚本**：`Select-String -Path x.ps1`、`Get-Content x.ps1` 不是执行 —— ⑤-B 的 `-Path` 只认 `Add-Type`，
  这几种形态既不抽取也不读盘；
- **单独出现 `shoot-dsh.mjs`**（不带 `--window`）：默认走 CDP，不碰前台，允许；
- **检索 / 写文档提到那条脚本**（没有 `node`）：`Select-String -Path tools\shoot-dsh.mjs -Pattern '--window'`、
  提交信息里写"禁止 `tools/shoot-dsh.mjs --window`" —— 2026-11-27 收紧后不再拦；
- **自起 headless 浏览器再驱动它自己**（`--headless` / `--user-data-dir` / `remote-debugging-port=`，
  读自己的 `/json/list`、对它自己的 page 求值）：不碰使用者窗口，**2026-12-02 起放行**；
  但同一条命令里只要出现 `dsh-app://` 或 `cdp-port`，说明打的是 DSH 那个渲染器 → 照拦；
- **`arguments.command` 不是字符串**：交给工具自己报错，闸门不抢它的活。

真机校准：会话 `session-b1fd7f3e` 的 349 条去重 pwsh 命令上，**命中 15 条、检索类误伤 0 条**；
全库 36915 条去重 shell 命令上，**命中 150 条，其中真执行 140 条、真误伤 3 条（0.008%）**（见下「全库复核」）。

## 全库复核（2026-11-27，这台机器）

| 项 | 数字 |
| :--- | :--- |
| 去重后的 pwsh/bash 命令 | **36915 条** |
| `decideUi` 命中 | **150 条** |
| 其中真会执行（真驱动桌面）的 | **140 条** |
| 其中真误伤（检索 / 写文档）| **3 条（0.008%）** |

那 3 条误伤全部来自规则 ③，形态全是"检索/写文档时提到 `shoot-dsh.mjs` 与 `--window`"：
两条是 `Select-String -Path tools\shoot-dsh.mjs -Pattern '...|--window|...'`（其中一条路径先存进 `$p`），
一条是 here-string 里写提交信息"也禁止 `tools/shoot-dsh.mjs --window`"。
规则 ①②（DllImport 声明位 / `[X]::API(` 调用位）在这个语料上**误伤 0 条 / 漏拦 0 条** ——
它们判的是代码结构，检索参数与说明文字里不会出现那个形状。

**规则 ③ 已于 2026-11-27 修掉这 3 条**（收窄写法在 36915 条语料上复验：**由拦转放 3 条（正好这 3 条误伤）、
由放转拦 0 条**，且 `node 'D:\...\tools\shoot-dsh.mjs' --window`、`node.exe ... --window --force-window` 仍照拦）。
同一个会话 `session-b1fd7f3e` 上重跑：改前命中 15 / 改后命中 14 / 由拦转放 1（那条正是提交信息 here-string）/ 由放转拦 0。

> **旧口径更正**：此前 README 写的是"1888 个会话 / 20631 条去重命令 / 命中 147 条，其中真执行 144 条、纯文本 3 条"。
> 那是**另一把尺子**（会话文件数、去重口径、以及"真执行"的人工判定都不同），
> 与上面这行 **36915 / 150 / 140 / 3** 不可混用：要引用数字时以上面那节为准，别再拿 20631 与 36915 对账。

> 本机用另一支独立抽取器重跑过一遍（1896 个会话文件 / 43055 条调用 / 去重 37017 条）：
> **改前命中 150、改后命中 147、由拦转放 3、由放转拦 0** —— 命中与误伤三项与上表**逐条吻合**；
> 去重总数差 102 条来自抽取口径（空命令与跨工具重复怎么算），不影响结论。

## 五条放行条件（按这个顺序判，任一条成立就放行）

1. 工具名不是 `pwsh` / `bash`，也不是 `write` / `edit`；是 `write` / `edit` 时，路径不在脚本扩展名里、
   或落在 `plugins/ui-guard/**` 白名单里；
2. `exec.arguments` 不是对象，或 `arguments.command` / `content` / `new_string` 不是字符串 / 是空串；
3. 五条判据一条都没命中（⑤-B 的脚本**读不出来 / 路径解析不到**也算放行，见上「⑤」那节）；
4. **闸门内部出异常**一律放行（只记一笔日志）——绝不能把工具调用搞崩；
5. 宿主没有提供 `tools.guard()` 时装不上闸门：只 `warn`，不抛错，不影响其它插件。

## 拒绝理由长什么样

模型可见，写的是**改道指引**而不是"不许"：

```
拒绝：不许用 Win32 抢前台焦点 / 驱动真实鼠标键盘。

原因：你在用 pwsh 内联 C# + user32.dll 做 SetForegroundWindow / SetCursorPos / mouse_event /
shoot-dsh --window —— 这会抢走使用者的前台焦点并移动他的真实鼠标，已经投诉过两次。

改成：
- 截图看界面 → shot_live（连 CDP，0.7 秒，不抢焦点）/ shot_session（自起 headless）
- 在后台真点按钮/打字/滚动 → shot_act（自起 headless，实测可见窗口 0 新增、前台焦点 0 变化）
- 验日夜两档 → shot_act 的 {type:'theme',scheme:'light'|'dark'}
- 读槽位/状态 → cordis_inspect_query

在 headless 里点不到某个东西时，停下来说清卡点，一起找替代路径。
```

④ 命中时用的是**另一份**理由（`src/decide.js` 的 `REAL_RENDERER_REASON`）：改道指引不同——
不是"别抢焦点"，而是"别在使用者的真窗口里点"；它照样提示只读诊断可以（读 `cdp-port`、看 `/json/list`），
要截图用 `shot_live`、要真点用 `shot_act`。

⑤ 命中时理由按门路分开（`scriptRunReason` / `scriptWriteReason`），但都会**点名是哪个文件**：
「要执行的脚本里有 Win32 抢前台 / 真鼠标键盘调用（`SetCursorPos`）……这条命令会跑 `x.ps1`」。
只写"不许"，模型会换一条命令把同一个脚本再跑一遍；写出文件与 API 名，它才知道该改哪里。
脚本里是 ④ 那种情况时，理由换成渲染器那份。

## 状态

只读工具 `ui_guard_status`：闸门是否挂上、至今拒绝几次、最近 5 次拒绝记录
（工具名 / 判据类型 / 时间 / 命令预览）。

记录落 `<DSH_HOME>/ui-guard/guard.log`（默认 `~/.dsh/ui-guard/guard.log`），
每行一个 JSON，**最多保留 500 行**，超了只留最新的。

`deny` 记录带**身份**与**双端预览**，为的是不再出现"截到 80 字、payload 一个字符都没留下"：

| 字段 | 内容 |
| :--- | :--- |
| `callId` | 哪一次调用（`exec.callId`） |
| `sessionId` | 哪个会话 / 子智能体（`exec.agent.id`） |
| `cmdHead` | 前 300 字（`cmd` 与它相同，只为向后兼容） |
| `cmdTail` | 后 120 字（命中的关键词常在中间偏后） |
| `cmdLength` | 原长（不是截断后的长度） |
| `cmdSha1` | 整条命令 sha1 的前 12 位，用来在会话里精确定位原文 |

`write` / `edit` 这类没有 `arguments.command` 的工具，用 `file_path` 做同样的预览与 sha1
（记录里另有 `path`）。

## 已知缺口

- **`plugins/vpn` 的 EasyConnect 自动登录拦不到**：它在**插件进程内**用
  `child_process` 直接拉起 Sangfor 客户端并往真窗口里点，不经过工具派发，
  所以 `tools.guard()` 这条钩子根本不会被调用。彻底挡住需要改那个插件本身
  （改成只提示、不自动点）。
- **拦不住"换个工具"**：这条闸门只覆盖 `pwsh` / `bash`。若将来出现别的工具
  也能直接驱动真桌面（例如某个能跑任意命令的新工具），要把它的名字加进
  `SHELL_TOOLS`。
- **判据是正则**：极端构造（把 API 名拆成变量拼字符串再调用）拦不住。
  这道闸门的目标是"拦住模型顺手写的那条"，不是对抗刻意规避。
- **规则 ④ 会连带拦掉"只读求值"**：`Runtime.evaluate` 在 B 组里，所以"只在真渲染器里读一读"
  也会被拦（全库 132 条里 124 条只是读）。这是判据的边界不是漏拦，取舍与后果见上「④ 的校准数字」末尾。
- **规则 ③ 曾误伤"检索/写文档提到这条脚本"，2026-11-27 已修**：旧写法只要
  `shoot-dsh.mjs` 与 `--window` 挨在一起就拦，于是 `Select-String -Path tools\shoot-dsh.mjs -Pattern '...--window...'`
  与提交信息里列举禁令都被拦（全库实测 3 条）。现在**要求同一行出现 `node` / `node.exe`**：
  检索与写文档不再被拦，而真去跑它的命令（`node 'D:\...\tools\shoot-dsh.mjs' --window`、
  `node.exe ... --window --force-window`）照拦。收窄复验：36915 条语料上**由拦转放 3（正好这 3 条）、由放转拦 0**。

  **仍存在的边界（属设计边界，不是遗漏）**：

  - **`write` / `edit` 只在脚本扩展名上判**（⑤-A）：同样的调用写进 `.js` / `.mjs` / `.ts` / `.md` 不拦
    —— 那条路误伤更高（改自己的代码、写文档都会被挡）；写进 `.ps1` 再跑才在视线内。
  - **`node -e` 字符串里的调用不在视线内**：判据锚的是命令行里同一行的字面 `node` 与脚本名，
    `node -e "..."` 里拼接出来的调用形态不在正则覆盖范围内。
  - **⑤-B 只认那几种"我要执行它"的形态**：路径是变量（`& $p`）、或文件读不出来、或超过 512 KB 的尾部
    有危险调用 —— 都按"放行 + 记一条 note"处理，不猜、不猜 cwd。
  - **判据① 的多行版会拦住"把样本正文塞进命令"的自测**：`node -e "…[DllImport(…)]` 换行
    `public static extern … SetCursorPos …"` 命中 —— 结构上真命中、意图是自测；取舍见
    「① 的多行版也进命令文本」末尾的**已知代价**（按"不藏、也不算误伤"处理，测试钉住）。

  这几条都是"能看到什么就管什么"的取舍：多拦就要往"猜命令语义"走，那会把误伤重新引回来。

## 校验

```bash
cd plugins/ui-guard && node --test test/*.test.mjs
```
