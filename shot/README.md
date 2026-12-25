# shot — 给 DSH 自己的界面截图，不打扰正在用的人

**一句话**：另起一个**完全独立的 headless 浏览器**，加载 DSH 的 Web GUI、切到指定会话、日夜各拍一张，**全程不碰使用者正在用的那个窗口**。
另有 `shot_live`：直接连 **DSH 桌面端自己的渲染器**，拍你此刻正在看的那个会话（像素与真窗口一致，但只能拍当前那一个）。

> 本文件是该插件目录的**索引 + 使用说明**：这个插件解决什么问题、五个工具怎么调、东西落在哪、
> 装进 profile 的命令、以及**它拍不到什么**。
> 工程规范见仓库说明，插件规范见 `插件规范.md`。

## 一、它解决什么问题

调试 DSH 插件经常必须"看一眼界面"：页签有没有出来、日夜两种模式配色对不对、弹层有没有被裁掉。
原来的做法是**跳到那个页面再截使用者正在用的窗口**，代价是**截图的那几秒他不能操作**——手一停，节奏就断了。

需求是截图期间不能占用使用者的操作：截图的几秒里，使用者仍在操作 DSH 里的其他内容。

所以这个插件换了个做法：**另开一个自己的浏览器进程**（自己的一次性临时 profile），
用它去加载同一份 Web GUI、切到目标会话、截图，然后把这个进程关掉。
使用者那个窗口一个像素都不动，鼠标键盘也不被占用——**可以边截图边操作**。

## 二、五个工具

| 工具 | 用途 | 会不会写盘 | 典型场景 |
| :--- | :--- | :--- | :--- |
| `shot_session` | **主入口**：按会话截图，默认日夜各一张（**另起一个隐藏浏览器**，任意会话） | 写（PNG 落到输出目录） | 「把这个会话的界面拍下来给我看」「日夜两种都拍」 |
| `shot_live` | **拍你此刻屏幕上那个会话**：直接连 **DSH 桌面端自己的渲染器**，像素与真窗口一致 | 写 | 「现在这个界面到底长什么样（含滚动条 / DPR / 字宽）」「他正在操作，想零成本拍一帧」 |
| `shot_open` | **快速看一眼**：同一个引擎、同一组参数，只把 `theme` 收成 `dark`/`light` 两选一 | 写 | 改完样式，先扫一眼夜间模式下有没有白底白字 |
| `shot_act` | **后台操作页面**：在**自己起的 headless 浏览器**里点 / 打字 / 按键 / 滚动，顺便截一张 | 写（只有 `screenshot` 动作写 PNG） | 「没人在电脑前，帮我把这个页面点到底」「验一下点完之后界面变成什么样」 |
| `shot_status` | **排障只读**：浏览器在哪、GUI 地址与鉴权 URL 能不能生成、输出目录、现有几张图、最新那张 | 不写（**不起进程**） | 报"拍不出来"时先跑它，别猜 |

### 怎么选：`shot_session` 还是 `shot_live`

两者不是"新替代旧"，而是**各覆盖一半场景**：一条能拍任意会话但只是"复刻版"，一条像素完全一致但只能拍你正看着的那个。

| 维度 | `shot_session`（A：隐藏浏览器） | `shot_live`（C：真渲染器） |
| :--- | :--- | :--- |
| **任意会话** | ✓ 给 `sessionId` 就能拍，哪怕他在看别的会话 | ✗ **只能拍主视图当前显示的那个**（DSH 只有一个主视图；要拍别的必须有人切过去，那就动了他的界面） |
| **不打扰** | ✓ 自己的进程、自己的临时 profile | ✓ 不抢焦点、不导航、不改结构（`Page.captureScreenshot` 只读画面）；**唯一会动界面的地方**是 `theme` 不是 `current` 时切主题，拍完还原 |
| **桌面桥** | ✗ 普通浏览器里 `globalThis.dshDesktop === undefined`（实测）→ `webview` 的「网站」页签降级"不支持"、原生对话框/文件选择不出现 | ✓ 桥本来就在（同一份渲染器） |
| **像素一致** | ✗ 字体渲染、滚动条宽度、DPR 可能与真窗口不同，只能判"布局/配色对不对" | ✓ 同一份渲染器、同内核、同 DPR、有滚动条 |

> `transcriptView` **不是**差异：宿主 `ui-chat` 配置里显式写了 `standard`，两个客户端一致。

所以判据很短：**要拍别的会话 → `shot_session`；要"就和真窗口一模一样" → `shot_live`。**
其余的差别只有代价：`shot_session` 一次「日+夜」真机实测 **26.4 秒**（两次独立浏览器进程），
`shot_live` 是连一个**已经开着**的渲染器，预期 **0.3–0.8 秒**（连 CDP ~50–150ms + 截图 ~150–400ms + 写盘 ~10–30ms，**估算、未实测**）。

### `shot_live` 会闪两下，但不会打断你

默认 `theme: 'both'` 要两张（日夜各一），而改主题只能改**他的窗口**那个：所以视觉上是
「**去 + 回**」两次闪烁——按"**当前主题优先**"的顺序来：当前是夜间就先拍夜间（**不切**）、
再切日间拍一张、最后**还原**回夜间。总共只切 **1 次**、还原 **1 次**，不是四个来回。

**这两下是刻意接受的代价**，换来的是"不用起进程、像素完全一致"；代价的边界说清：

- 拍照期间**不抢焦点、不导航、不改 DOM 结构、不切会话**——他的鼠标键盘照常；
- 只在"要拍另一种主题"时才切，切完**逐项还原三件套**并**回读确认**；`themeRestored` 三态：
  `true` = 还原后回读成功且与拍之前一致；`false` = 回读成功但不一致（摘要写「界面主题可能停在切换后状态，请看一眼」）；
  `null` = 还原后**没能回读确认**（页面没响应，摘要写「还原后没能回读确认（页面没响应），请看一眼界面主题」）。
  **"还原脚本返回 true"不算还原成功**——只认回读结果；
- `theme: 'current'`（**只拍现在这一档**）是**完全不碰界面**的那一档：一次主题脚本都不执行；
- 若拍照时这个会话**还在生成**（输入区主按钮 `aria-label` 是「停止生成」，或页面有 `[data-running="true"]`），
  图里就是**中间态**——摘要会附一句「**拍的时候会话仍在生成，图里是中间态**」，不把它说成稳定画面。

### 一把锁：所有 `shot_live` 都进同一把界面互斥锁

`shot_live` 要**读使用者的窗口**（`theme` 不是 `current` 时还会**改**它），`shot_session` / `shot_open` 要**起 headless 进程**——
两类资源各自有界，但**不是同一条队列**：

| 闸 | 谁走 | 上限 | 说明 |
| :--- | :--- | :--- | :--- |
| `createUiLock`（界面互斥） | **所有 `shot_live`**（`theme: 'current'` 也进） | **1（严格串行）** | 两个实拍同时切主题会互相踩：后一个把主题改了，前一个拍到的就不是它要的那档；还原时还可能把对方的中间态当成"原样"写回。**`current` 也进锁**，只是它一个主题脚本都不发——否则它会与正在切主题的 `both` 并发，拍到"切到一半"的中间态 |
| `createPool`（浏览器池） | `shot_session` / `shot_open` | **2** | 每次起一个约 40 MB 的 headless 进程，不能无限开；两个并行是安全的（各自独立 profile） |
| 队列等待上限 | 两个闸都是 **60 秒** | — | 超了返回 `ok:false`，摘要写明"**没有动你的界面**"（任务根本没执行） |
| 排队时长 | 顶层 **`queuedMs`** | — | 一眼看出这次是"排队等出来的慢"，而不是拍得慢；没排队就是 `0`。`theme: 'current'` 也排队，所以它的 `queuedMs` **可能不是 0** |
| 出队保证 | **异常也出队** | — | 任务抛错也走 `finally` 放槽位，不会把后面所有调用一起堵死 |
| 错误文案 | 两种分开 | — | **只有排队超时**才说"排队超时"（任务根本没执行）；**任务自身的错误原样透出**，不再统一写成"排队时出错" |

### 后台操作页面（`shot_act`）

另外四个工具只「看」，`shot_act` 是唯一会「动」的一个：它在**自己起的 headless 浏览器**里点、打字、按键、滚动，
全程不碰使用者的窗口与鼠标键盘。

它解决的是这种活：**没人在电脑前**，但需要一个页面被真的点过一遍（登录后走到某一屏、把折叠面板展开、滚到底部看
有没有错位），并且顺手把结果拍下来当证据。这类事以前只能让使用者自己点，或者用 `webview` 的 `page_*`（那会跳他的界面）。

#### 参数

| 参数 | 必填 | 默认 | 含义 |
| :--- | :--- | :--- | :--- |
| `url` | 否 | **`about:blank`** | 要在自己的 headless 里打开的地址。只允许 **http / https / data / about:blank**；**`file://` 被拒**（见下面的闸门 2）。给了 `sessionId` 时它被忽略 |
| `sessionId` | 否 | 不给就不开 DSH | 给了就在**后台**打开 DSH GUI 并切到该会话，相当于「无人值守地操作 DSH 界面」。它同时**启用闸门 3**（见下） |
| `actions` | **是** | — | **1–40 项**动作数组，见下表；按顺序执行。**某一步失败不会中断后续步骤**（每步都记结果），被闸门挡下的步骤进 `blocked` 且**完全不执行** |
| `width` / `height` | 否 | **1440 / 900** | 视口尺寸（CSS 像素）。注意高度默认是 **900**（`shot_session` 是 1000），两边不同源 |
| `outDir` | 否 | `<DSH_HOME>/shots/<发起会话 id>/` | 只有 `screenshot` 动作会写盘；文件名 `act-<时间戳>-<两位序号>.png` |
| `timeoutMs` | 否 | **60000** | 整次调用的上限；动作多时给大一点 |
| `confirm` | 否 | **`false`** | **会给 DSH 会话发消息的步骤**（`type` 带 `submit:true`、或 `press` 一个 Enter）**必须显式 `true`**，否则那一步被拦并进 `blocked` |

> **`data:` URL 的坑（真机踩过）**：`url` 用 `data:` 且内容含非 ASCII 时，**必须带 `;charset=utf-8` 或整体 percent-encode**，
> 否则浏览器按 US-ASCII 解码 → 页面是乱码、`expect` 断言会失败（这是 `data:` URL 的规范行为，不是插件缺陷）。

#### `actions` 有哪几种

| 动作 | 干什么 | 关键字段与要点 |
| :--- | :--- | :--- |
| `click` | 在目标上按下再松开 | `selector`（CSS）**或** `x`/`y`（视口坐标），二选一。走**真实鼠标事件**：`mouseMoved` → `mousePressed` → `mouseReleased`，不是 JS 的 `element.click()` |
| `type` | 往当前焦点里输入文本 | `text`；走 `Input.insertText`。打字前要先 `click` 把焦点给到输入框。`submit: true` 才会在输入后按 Enter（**默认不按**，避免误发消息） |
| `press` | 按一个键 | `key`：`Enter` / `Tab` / `Escape` / `ArrowDown` 这类键名；走 `Input.dispatchKeyEvent`（keyDown + keyUp） |
| `scroll` | 滚轮滚动 | `deltaY`（正数向下）/ `deltaX`；走 `Input.dispatchMouseEvent` 的 `mouseWheel`，可选 `selector` 指定落点 |
| `wait` | 等一会儿 | `ms`，**上限 10000**；到点继续，不轮询页面状态 |
| `expect` | 断言 | `text`（正文里应出现的子串）/ `url`（地址里应包含的子串）；不符合就**如实失败**，不静默跳过 |
| `screenshot` | 拍一张 PNG | 唯一的写盘动作；文件路径在 `steps[].file` 与 `files[]` 里 |

> **`confirm` 只在给了 `sessionId` 时才起作用**（`dshGui` 为真）：往普通的 http 页面打字、按 Enter 不是"给会话发消息"，
> 不拦。

#### 安全闸门（这五条是硬约束，不是建议）

| # | 闸门 | 具体行为 |
| :--- | :--- | :--- |
| 1 | **只连自己起的 headless 浏览器，绝不驱动使用者的真渲染器** | `shot_live` 那条路（连 `dsh-app://` 真渲染器）**完全没有**鼠标/键盘能力；`shot_act` 的进程是它自己起的、临时 profile、退出即删 |
| 2 | **`file://` 被拒** | 不允许拿它去读本机文件；只接受 http/https（或 `about:blank` 这类默认空白页） |
| 3 | **给 DSH 会话打字并按 Enter 必须显式 `confirm: true`** | 那等于**替使用者给他的会话发消息**——副作用出在他身上，不是我们自己的浏览器里。不给 `confirm` 时该步被拦并进 `blocked` |
| 4 | **被拒的步骤进 `blocked`，不会静默跳过** | 你说"点了三下"，返回里就必须能看出哪一下没点成、为什么；不允许"看起来全都执行了" |
| 5 | **每次调用都杀进程、删临时 profile** | 与截图那条路同一套收尾；`cleanupWarning` 非空时**如实报**（那是"可能有残留"，不是"已清理干净"） |

#### 和 `webview` 的 `page_*` 有什么区别

`webview` 的 `page_click` / `page_type` / `page_press` 也能点、也能打字，**但那些动作打发在「网站」页签里的
`<webview>` 上——那是使用者主窗口里的一个页签**：会跳他的界面、要他切过去看、还会占用他的焦点。适合「他在旁边看着、
agent 帮他干」的场景。

`shot_act` 相反：**它开在自己起的 headless 里，零干扰**，你不知道也不会跳你界面。适合「没人在电脑前，先跑一遍」。

| 维度 | `shot_act` | `webview` 的 `page_*` |
| :--- | :--- | :--- |
| 页面跑在哪 | 自己起的 headless 浏览器（临时 profile） | 使用者主窗口的「网站」页签（`<webview>` 租约） |
| 会不会跳他的界面 | ✗ 不会（零干扰） | ✓ 会（切页签、占焦点、他能看见） |
| 要人在场吗 | 不需要 | 适合在场时（过验证码、扫码、真人看着） |
| 登录态 | 一次性 profile，**没有他的登录态** | 有（用的是他那个 webview 的会话） |
| 桌面桥 | 无（`globalThis.dshDesktop === undefined`，实测） | 有 |

#### 零干扰的实测依据（真机）

headless + `windowsHide: true` 时，**截图/操作期间新可见窗口 0、抢焦点 0**（真机点过窗口数）。
对照实验：**去掉 `windowsHide`** 就会弹控制台窗口并抢焦点——所以这一项不是"大概不会打扰"，是**实测的**。
（这条对照也是上一版给收尾 `taskkill` 补 `windowsHide` 的原因：GUI 宿主下它会弹控制台。）

#### 实现状态（**照实写**）

| 项 | 状态 |
| :--- | :--- |
| `src/drive.mjs`（引擎：地址闸门、动作归一、`planActions` / `gateOf`、CDP 输入分派、收尾） | **已在仓库里**（797 行） |
| `lib/schemas.js` 的 `ACT_PARAMETERS` / `ACT_OUTPUT` / `ACT_ACTION` / `ACT_STEP` / `ACT_BLOCKED` | **已注册** |
| `index.js` 的 `TOOL_NAMES` 与工具注册 | **已接上**：`TOOL_NAMES` 现在是 `shot_session` / `shot_open` / `shot_live` / `shot_act` / `shot_status`，`index.js` 里也有 `name: 'shot_act'` 的注册 |
| `test/` 下的 `drive` 用例 | **0 条**：`test/*.mjs` 里搜 `drive` / `shot_act` / `ACT_PARAM` / `planActions` / `gateOf` 全部 0 命中 |
| 端到端真机验证 | **未实测**——"点一下真的点到了"这件事**没有任何一次真机记录** |

> 所以本节写的机制、闸门、参数来自**实现代码**（`src/drive.mjs` + `lib/schemas.js` + `index.js`），
> 接线已完成；但**"调一次 `shot_act` 跑通"未实测**，且**引擎纯函数层（闸门/地址解析）连单元测试都没有**。
> 这两条是它现在的真实成色，别当成"已经验过的工具"。

#### 边界：这些场景不能用 `shot_act`

| 不能用 | 为什么 | 该用什么 |
| :--- | :--- | :--- |
| 「网站」页签里的 `<webview>`（要它的**租约**） | 租约是宿主的 `will-attach-webview` 白名单给的，只在真渲染器里成立；headless 里根本没有这个页签 | `webview` 的 `page_*` |
| **原生对话框 / 系统文件选择框** | 不是页面 DOM，headless 页里压根没有它们 | 无（结构边界，见第六节） |
| 需要**真渲染器像素**才能判的事 | headless 与真机在字体渲染、滚动条宽度、DPR 上可能有差异 | `shot_live` |

### 参数

> ⚠️ **参数名与默认值以 `lib/schemas.js` 注册的 JSON Schema 为准**（`index.js` 引用它；`lib/args.js` 是纯函数层、
> `src/` 是引擎：`cdp.mjs` / `browser.mjs` / `wait.mjs` / `capture.mjs` / `live.mjs` / `ui-lock.mjs`）。下表已对着当前代码核过一遍；
> 若日后实现在这里之外改了字段，**先改本文再改代码**——仓库规矩是设计与实现不许分叉
> （`插件规范.md`）。

**`shot_session`**（主入口；工具超时 240 秒）

| 参数 | 必填 | 默认 | 含义 |
| :--- | :--- | :--- | :--- |
| `sessionId` | 否 | **发起这次工具调用的会话** | 要拍的会话 id（`session-…`）。不给就拍调用者自己所在的那个会话 |
| `theme` | 否 | **`both`** | **`both` / `dark` / `light`**（枚举值就是这个拼写）。`both` = **先日间后夜间各一张**，与摘要里的顺序一致 |
| `width` | 否 | **1440** | 视口宽（CSS 像素），允许 200–5120 |
| `height` | 否 | **1000** | 视口高（CSS 像素），允许 200–5120 |
| `outDir` | 否 | `<DSH_HOME>/shots/<发起会话 id>/` | 图片输出目录 |
| `fullPage` | 否 | **`false`** | 整页截图（`captureBeyondViewport`）；默认只拍视口 |
| `waitMs` | 否 | **20000** | 等页面与会话就绪的上限（允许 500–180000）；超时**如实报没等到**，不返回半张图冒充成功 |

**`shot_live`**（拍真渲染器；**没有** `width` / `height` / `waitMs` —— 窗口尺寸和"等不等"都不归它管）

| 参数 | 必填 | 默认 | 含义 |
| :--- | :--- | :--- | :--- |
| `sessionId` | 否 | **页面当前显示的那个** | 只用来**核对**：与当前显示的不一致就直接失败（摘要写「当前显示的是 X，不是 Y」），**绝不偷偷切过去** |
| `theme` | 否 | **`both`** | **`current`**（只拍现在这一档，**一次主题脚本都不执行**）/ `dark` / `light`（临时切，拍完还原）/ `both`（日夜各一张，**第一张拍当前主题、不切**） |
| `waitForIdle` | 否 | **`false`** | 拍之前若会话正在生成，最多等它安静下来 **30 秒**；等不到照拍，并在摘要标注中间态 |
| `fullPage` | 否 | **`false`** | 整页截图；默认只拍视口 |
| `outDir` | 否 | `<DSH_HOME>/shots/<发起会话 id>/` | 图片输出目录 |

**`shot_open`**（快速看一眼；参数与上面**同一组**，只有 `theme` 收窄成两选一）

| 参数 | 必填 | 默认 | 含义 |
| :--- | :--- | :--- | :--- |
| `sessionId` | 否 | 同 `shot_session` | 同上 |
| `theme` | 否 | **`dark`** | **`dark` / `light`** 两选一（这里**没有 `both`**：它只拍一张） |
| `width` / `height` | 否 | 1440 / 1000 | 同上 |
| `outDir` | 否 | `<DSH_HOME>/shots/<发起会话 id>/` | 同上 |
| `fullPage` | 否 | `false` | 同上 |
| `waitMs` | 否 | 20000 | 同上 |

**`shot_status`**：无参数，只读，**不起进程**。返回找到的浏览器（路径/名字或没找到的原因）、
GUI 地址与鉴权 URL 能否生成、默认输出目录、以及 `<DSH_HOME>/shots/<发起会话 id>/` 里现有几张图与最新那张的路径/时间。

**返回值要点**（`shot_session` / `shot_open`）：`ok`（**全部拍成才为 true**，部分失败也是 `false`——已拍的图照样返回）、
`summary`（一句话结论：几张、路径、日夜哪种、轮数、用时、失败原因）、
`theme` / `sessionId` / `origin` / `outDir` / `elapsedMs`、
`queuedMs`（**在浏览器池里排队等了多久**；没排队就是 `0`）、
`shots[]`（每张 `scheme` / `file` / `bytes` / `width` / `height` / **`ready`** / `elapsedMs` / `rounds` / **`reason`** / `state`）、
`failures[]`（`scheme` / `error`）、`file`（**第一张**的路径，方便只要一张的场合）。
**读图就取 `shots[].file`，不要自己拼路径；判断这张能不能用要看 `shots[].ready`**——
`ready:false` 表示"图出来了但没等稳"，`reason` 会说清卡在哪一条。

**返回值要点**（`shot_live`）：`ok`（至少拍到一张且没有失败）、`summary`、`tool` / `theme` / `sessionId`（**页面当前显示的那个**）/
`port`（调试口端口）/ **`targetCount`**（找到几个 `dsh-app://` 页面；**多窗口时取第一个**，当前桌面端只有一个主窗口）/ `outDir` / `elapsedMs` /
**`queuedMs`**（**所有 `shot_live` 都排队**，含 `theme: 'current'`；没排队就是 `0`）/ **`themeChanged`**（本次为拍图切过主题没有）/
**`themeRestored`**（三态：`true` = 还原后回读成功且与拍之前一致；`false` = 回读成功但不一致，摘要写「界面主题可能停在切换后状态，请看一眼」；
`null` = 还原后**没能回读确认**（页面没响应），摘要写「还原后没能回读确认（页面没响应），请看一眼界面主题」。
没切过主题时没有还原动作，`themeRestored` 也是 `null`——用 `themeChanged` 区分这两种 `null`）、
`shots[]`（每张 `scheme` / `file` / `bytes` / `width` / `height` / `sessionId` / **`themeChanged`**）、
`failures[]`、`file`。**它没有 `ready`**：真渲染器拍到什么就是什么，没有"等没等到"这回事；
但"会话还在生成"会被摘要点名（「拍的时候会话仍在生成，图里是中间态」）。

**返回值要点**（`shot_act`）：`ok`（**所有步骤都成、且至少有一条动作**才为 true；被闸门挡下的也算没成）、
`summary`（几步成、页面在哪、失败的逐条点名、截图在哪、收尾有没有警示）、`tool` / `url` / `title` /
`origin` / `sessionId`（后两个只在给了 `sessionId` 时有值）/ `outDir` / `elapsedMs` / **`queuedMs`**（在浏览器池里排队等了多久）/
**`steps[]`**（每步 `index`（从 1 起）/ `type` / `ok` / `ms` / `detail` / `url`（**执行这一步之前**的地址，用来追溯"我动过什么"）/ `file`（只有 screenshot 步有））/
**`blocked[]`**（被闸门挡下的：`index` / `type` / `reason`，**这些步骤一步都没执行**）/ `files[]`（这次落盘的截图路径）/
`stopReason`（为什么提前结束：超时 / 起不来；正常跑完为 `null`）/ **`cleanupWarning`**（收尾没干净时的警示；干净为 `null`——**非空就是"可能有残留"，不是"已清理干净"**）。

**判读口径**：`steps[].ok:false` 不会中断后续步骤，所以一次调用里**可能部分成功**；先看 `blocked` 有没有东西（那是被拦下来的，
不是失败），再看 `steps` 里哪几步 `ok:false`，最后看 `files` 有没有你要的那张图。

## 三、输出目录与文件命名

| 项 | 值 |
| :--- | :--- |
| 默认目录 | **`<DSH_HOME>/shots/<发起会话 id>/`**（`outDir` 可改） |
| 文件名 | **`<前缀>-<light\|dark>-<ISO 时间戳>.png`**；`shot_session` / `shot_open` 的前缀是 `shot-<会话 id 前 16 个安全字符>`（`session-…` 里的连字符保留，其它字符剔掉），拿不到会话 id 就是 `shot`；`shot_live` 的前缀是 `live-<会话 id 前 16 个安全字符>`，读不到会话 id 就是 `live`。时间戳是 `toISOString()` 把 `:` 与 `.` 换成 `-`（Windows 文件名不许有冒号）。**`shot_act` 是另一套**：`act-<时间戳>-<两位动作序号>.png`（没有 `light`/`dark` 段——它拍的是操作现场，不是主题对照） |
| 例子 | headless：`…\shots\<会话 id>\shot-session-109b8d08-light-2026-11-25T04-28-37-123Z.png`；真渲染器：`…\shots\<会话 id>\live-session-109b8d08-dark-2026-11-25T04-28-37-123Z.png`；后台操作：`…\shots\<会话 id>\act-2026-11-26T04-28-37-123Z-03.png` |
| 日夜两张 | 一次 `shot_session`（`theme: both`）给出**两条**路径，**先日间后夜间**——但取图请按返回的 `shots[].scheme`，不要按顺序假定 |
| 格式 | **PNG**（`Page.captureScreenshot` 的 `format: 'png'`，`fromSurface: true`） |
| 覆盖 | 文件名带毫秒级时间戳，**实际不会同名**；要复核历史就按时间读目录 |
| 归属 | 默认按**发起会话**分目录；会话被 `session-gc` 删除时，`<DSH_HOME>/shots/<会话 id>/` 一起搬进隔离区。**不要**把 `outDir` 指到 `10_资料` 去复制一份——原图只留在这里。 |

**不要复制到文档目录**：报告里需要图时引用这里的绝对路径即可；原图随会话删除，报告里的图会失效——这是有意的，避免同一张图存两份。真要长期留档，把图作为附件交给 `inbox` 归档，不要手工复制。

**以工具返回的绝对路径为准**（`shots[].file`）。上面这套格式是实现细节，改实现时可能变——
但只要你取返回值，就不会被它影响。

## 四、依赖与环境

| 项 | 事实 |
| :--- | :--- |
| 浏览器 | 需要本机有 **Edge 或 Chrome**。本机实测：Edge 158（`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`）与 Chrome 158 都能用 `--headless=new` 出图 |
| npm 依赖 | **零依赖**。只用 Node 内置模块 + 全局 `fetch` / `WebSocket`（Node 22+ 自带），仓库里没有 `dependencies` |
| 构建 | **免构建**。`index.js` 直接是 ESM 入口，没有打包步骤 |
| 鉴权 | 旧宿主走 `connection.authenticatedUrl()` 给的 **`?token=` URL**；新宿主（0.2.0 起）`connection` 没有该方法，改为主动发 `webserver/entry-url` 事件取 `host-authentication-token` 贡献的带令牌入口。真机结论：**token 只对 `GET /` 生效**，宿主随后 `303 → ./` 时下发 **HttpOnly cookie**，浏览器自己收下——插件进程里**根本拿不到那份 cookie**，所以它既不取、也不因"取不到"而失败。**不读、不存、不碰使用者的浏览器 cookie** |
| 选会话 | **点侧栏里那一行**：等 `[role="treeitem"][data-row-key^="session:"]` 出现（实测约 **8.8 秒**）→ 找 `data-row-key="session:<id>"` → 必要时先展开折叠的工作区 → `scrollIntoView` + `click()`。**注入 `localStorage['dsh.sessions.current']` 不生效**（应用在 boot 时会把它覆盖回"最近/空白"会话；配合 `waitForDebuggerOnStart` 还会把页面卡在 `phase: hero`） |
| 主题 | **三件套一起设才真的换配色**：`html[data-ds-theme-source]`、`html.style.colorScheme`、**`body[data-ds-dark-theme]`**。只设前两个、或只调 `Emulation.setEmulatedMedia`，`--dsw-alias-*` 令牌不会换（日夜两张会一样）。**事实前提**：宿主主题偏好存在 Host 设置 `ui-theme.preference`（本机当前 = `dark`），所以**新开的一次性 profile 默认就是夜间**——日间那张必须靠这套 toggle 切出来 |
| 进程 | **每次截图起一次浏览器进程**：真机实测**一次「日+夜」共 26.4 秒**（含**两次独立浏览器进程**：起浏览器 2–3 秒、等侧栏会话行约 8.8 秒、每张截图 <1 秒）；拍完就退；profile 是一次性临时目录，进程退出即删 |
| 测试 | 离线：`node --test test/args.test.mjs test/tools.test.mjs test/live.test.mjs test/live-queue.test.mjs` → **84/84 通过**（纯函数层 + 工具层 + 真渲染器离线路径 + 两个闸；假 CDP / 假调试口 / 假 fs，不需要真浏览器）。真机：**2026-11-25 12:46 已跑通 headless 那条路**——装进 profile（`applied`）→ `shot_status` 报出 Edge 与输出目录 → `shot_session` 拍出**2 张 1440×1000**（日间白底深字 / 夜间 `#151517` 底浅字），内容是当前会话。**`shot_live` 的真渲染器路径尚未真机验证**：当前 DSH 进程没带 `--remote-debugging-port`，端口文件里的 **53050 是上一代残留**、连上去 **ECONNREFUSED**，需带调试口重启后复验 |

## 五、装进 profile

```bash
plugin_manager install_bundle(target="link:<本目录绝对路径>")
```

装完的验收判据（三条，缺一条就是没生效）：

1. `plugin_manager` 的返回里是 `application: "applied"`；
2. profile 的 `package.json` 里出现这条 `link:` 依赖，`dsh.profile.bundles` 里有它；
3. 工具面里出现 **`shot_status`**——它是只读的，先跑它：能返回浏览器路径与输出目录，说明插件真的挂上了。

症状对照表（"装了但工具不见"）见 `部署说明.md`。

## 六、边界与已知差异（**这一段比上面都重要**）

| 边界 | 说明 | 怎么自己再验一遍 |
| :--- | :--- | :--- |
| **`shot_live` 只能拍当前主视图的会话** | DSH 只有一个主视图；`shot_live` 拍的就是"他现在屏幕上那一个"。传 `sessionId` 只是**核对**，对不上就失败（「当前显示的是 X，不是 Y」）——**它不会替你切会话**。要拍别的会话请用 `shot_session` | 让一个会话在前台、`shot_live` 传另一个会话的 id：预期 `ok:false` 且摘要点名两个 id，且**界面没有任何变化** |
| **`shot_live` 依赖 DSH 带调试口启动（真渲染器路径尚未真机验证）** | 端口在 `<DSH_HOME>/webview/cdp-port.txt`（由带 `--remote-debugging-port` 的启动方式写入）。**首次使用前需要以 `--remote-debugging-port` 启动 DSH 一次**；三种失败（文件没有 / 内容不是端口 / 端口连不上）各自会说清原因与下一步。**端到端（连 CDP → 出图）尚未实测**，不许当成已验证 | 直接调 `shot_live`：预期失败并说明需要带调试口启动；重启后再调一次，**成功与否以实际返回为准**（这条还没验过） |
| **拍不了原生弹窗 / 系统对话框** | `alert` / `confirm` / `prompt`、文件选择框、系统级对话框都不是页面 DOM，headless 页里压根没有它们。**这是结构边界，不是"偶尔失败"** | 造一个 `confirm()` 再拍：预期是**图里没有那个框**（页面本身就没有它）。别指望 `shot_status` 报这个——它只报环境 |
| **必须有 Edge 或 Chrome** | 两个都找不到就出不了图；这不是"降级"能补的 | 把 PATH/安装目录都挪走再跑一次，看报错是否**点名找过哪些路径** |
| **每次截图起一次浏览器** | 不是"持续连接"：一次「日+夜」真机实测 **26.4 秒**（两次独立进程），要做十次就是十次进程 | 连跑三次 `shot_open`，看总耗时是否线性 |
| **像素不等于真机** | headless 渲染在**字体与滚动条**上可能与使用者的真窗口有细微差异——**不能当像素级基准**，只能用来判断"布局对不对、配色对不对" | 同一状态各拍一次（headless vs 他那个窗口），比字体渲染与滚动条宽度 |
| **拍的是 Web GUI，不是 Electron 外壳** | 插件加载的是 DSH 的 Web GUI，窗口边框、标题栏、系统菜单不在画面里 | —— |
| **会话要在渲染完成之后才有内容** | 判据用的是**前端真实属性**，四条：读得到页面状态 → `[data-conversation-content]` 的 `data-conversation-session` 等于目标会话 → `data-content-phase="active"`（取值 `settling` / `hero` / `active`；**`hero` = 空白/新会话，属于"继续等"而不是"就绪"**）→ 输入区主按钮 `aria-label` 不是「停止生成」。没有 `data-content-phase` 的旧 DOM 才退回"`[data-chat-turn]` 至少一条"。宿主另注入 `__DSH_BOOT_READY__`。**不用「`[data-chat-turn]` 数量 > 0」当硬条件**（空白会话本来就是 0） | 对一个空白新会话截图：预期返回 `ready:false` + 原因**"还停在空白页（hero）"**；对一个正在生成回复的会话截图：预期 `ready:false` + "仍在生成" |
| **没等到就绪时，图仍然会给** | 这是实现里刻意分开的两件事：`error`（整次截图失败，没有图）与 `ready:false` + `reason`（**图出来了，但没等稳**）。所以看到 `shots[].file` 不等于"这张可用"——**先看 `ready`**，`false` 时读 `reason` | 故意对一个正在生成的会话拍一张，看返回是不是 `ok:true` 但 `shots[0].ready:false` 且 `reason` 非空 |
| **一次性 profile** | 好处是隔离、不污染使用者的登录态；代价是**每次都要重新走一遍 token 换 cookie**，拿不到"上次那个页面"的现场。另外：因为宿主 `ui-theme.preference` 本机 = `dark`，**新 profile 默认是夜间**，拍日间必须显式切 | —— |

## 七、本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。**`dsh.bundle.patch` 是它能不能生效的开关**；`files` 里要列出真正发出去的文件 |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行，id = `shot`） |
| `index.js` | 宿主半边入口（`name` / `inject` / `apply`）**+ 五个工具的注册（参数/输出 schema 在 `lib/schemas.js`）** + 把宿主服务拼成引擎入参、把结果说成人话；**队列注入点**是 `deps.uiLock` / `deps.browserPool` |
| `lib/args.js` | 纯函数层：参数校验与默认值、`theme` → `schemes`、文件名前缀、摘要文案、返回值的无损化（**测试直接 import 这一层，不需要宿主也不需要真浏览器**） |
| `lib/schemas.js` | 五个工具的**参数与输出 schema**（声明式数据；`shot_live` 的 `theme` 归一 `liveThemeOf` 也在这里） |
| `src/browser.mjs` | 找浏览器（Chrome / Edge / Chromium）、拼启动参数、等调试口 |
| `src/cdp.mjs` | CDP 连接、命令收发、端口探测 |
| `src/wait.mjs` | 页面状态读取与**就绪判据**（`data-content-phase` / `__DSH_BOOT_READY__` / 生成中），以及主题与会话注入用的两段脚本 |
| `src/capture.mjs` | 起进程、开 browser context、切会话、按主题逐张拍、收尾（`captureSession` 是唯一入口） |
| `src/live.mjs` | **拍真渲染器**：读调试口端口 → 验活 → 只挑 `type=page` 且 `dsh-app://` 的 target（多窗口取第一个，`targetCount` 报找到几个）→ 核对会话 → （可选）切主题 → `Page.captureScreenshot` → 还原并**回读确认**（`captureLive` 是唯一入口） |
| `src/drive.mjs` | **后台操作**：地址闸门（拒 `file://`）→ 选端口 → 临时 profile → `spawn`（`--headless=new` + `windowsHide`）→ 逐条动作（`Input.dispatchMouseEvent` / `Input.insertText` / `Input.dispatchKeyEvent` / `mouseWheel`）→ 收尾（杀进程 + 删 profile）。纯函数层 `normalizeActions` / `planActions` / `gateOf` / `resolveTarget` 可直接单测 |
| `src/ui-lock.mjs` | **串行队列**：`createUiLock`（**所有 `shot_live`** 一次一个，`current` 也进但不发主题脚本）/ `createPool`（并发上限，给 `shot_session` 用）；`run()` 返回 `{ value, queuedMs }`，超时抛 `code: 'queue-timeout'`，**异常也出队** |
| `test/args.test.mjs` | 纯函数层测试（参数、默认值、命名、摘要） |
| `test/live.test.mjs` | **真渲染器那条路**的离线测试（假 CDP / 假调试口 / 假 fs）：调试口三种失败、target 只挑 `dsh-app://`、会话核对、`theme` 动没动、还原有没有做、无损 JSON |
| `test/live-queue.test.mjs` | **两个闸**的离线测试：串行 / 并发上限、60 秒超时、`queuedMs`、**异常也出队** |
| `test/tools.test.mjs` | 工具层测试（假 ctx + 假引擎：工具怎么注册、失败怎么说、返回值形状） |
| `README.md` | 本文件 |

## 八、来源

**原创实现，未复制外部代码。**

（若日后借鉴了外部实现，必须在这里补：来源仓库地址、许可证、复制了哪一部分——见仓库说明 1.4。）
