/**
 * 闸门的判定核心：**纯函数**，不碰宿主、不碰日志、不读盘，方便单测与校准。
 *
 * 输入一次工具调用（`{ name, arguments }`），输出：
 *   - `{ action: 'allow' }` —— 放行；
 *   - `{ action: 'deny', reason, kind }` —— 拒绝，`reason` 是模型可见的理由。
 *
 * ## 为什么需要它
 *
 * 有个会话反复用 `pwsh` 内联 C# + `user32.dll` 做 `SetForegroundWindow` /
 * `SetCursorPos` / `mouse_event`，**抢走使用者的前台焦点并移动他的真实鼠标**（已投诉两次）。
 * 禁令只写在对话上下文里 → 上下文一长就失效。所以必须机械拦截，不靠"记得"。
 *
 * ## 刻意收紧的五条判据（①②③ 在 700 条真实 pwsh 命令上校准过；⑤ 在 1953 个会话上复核）
 *
 * 拦的是**声明位**与**调用位**，不是"命令里出现某个 API 名"：
 *   - 声明位：`[DllImport(...)]` 后面跟着同名 API —— 同一行（①），或**跨行**写在同一条命令 /
 *     同一个脚本里（① 的多行版，2026-12-02 起命令文本上也启用）：都是真的在 P/Invoke；
 *   - 调用位：`[Win32]::SetCursorPos(` —— 这是真的在调；
 *   - `shoot-dsh.mjs` 与 `--window` 在 80 字符内相邻、且同一行有 `node` —— GDI 抓窗口要求
 *     窗口在前台，这条路必然诱导抢焦点（只提这两个词、没有 `node` 的检索/文档不算）。
 *   - **A 组 ∩ B 组**（2026-12-02 新增）：`dsh-app://` / `cdp-port` / `/json/list` **同时**与
 *     `.click(` / `dispatchEvent(` / `Input.dispatch` / `.focus(` / `scrollIntoView(` /
 *     `Runtime.evaluate` 出现 —— 那是"连上 DSH 真渲染器 + 在它上面点"，等于驱动使用者正在
 *     看的那个窗口。**只读诊断（只碰 A 组）与只检索（只碰 B 组）都放行**，这是这条判据的
 *     全部意义：单独任一组都是有价值的正常动作。
 *   - **⑤ 脚本门路**（2026-12-02 新增，全库 1953 个会话上统计出来的两个盲区）：
 *     A（辅）`write` / `edit` 把危险调用**写进** `.ps1` / `.cs` 这类脚本文件；
 *     B（主）`pwsh -File x.ps1` / `& x.ps1` / `. x.ps1` / `bash x.sh` / `Add-Type -Path x.cs`
 *     **跑的是一个内容危险的脚本文件**。实测：落盘的危险内容 55 次（43 个文件），
 *     其中 **54 次同会话后来用 pwsh 点名那个文件去跑** —— 也就是说"只看命令行"那版
 *     对这条路径是瞎的，而它已经真实发生过 54 次。B 的判定是**读文件内容再判**，
 *     而内容用的声明位规则必须是**多行版**（`R_IMPORT_MULTILINE`）：真实 C# 的
 *     `[DllImport("user32.dll")]` 与函数名不在同一行，① 的同一行写法在文件内容上等于没上。
 *
 * 于是一整类正常命令**不会**被误伤：`Select-String -Pattern 'SetCursorPos'`、
 * 提交信息里列举禁令、文档里描述禁令、`Get-Content ...cdp-port.txt`、
 * `Invoke-RestMethod http://127.0.0.1:PORT/json/list`、`git status`。实测 700 条里命中 36 条
 * 该拦的、检索类误伤 0 条。
 */

import path from 'node:path'

import {
  commandDeclarationHit,
  R_IMPORT,
  R_IMPORT_MULTILINE,
  R_INVOKE,
} from './import-scan.mjs'

// 声明位（① 同一行 / 多行）与调用位（②）住在 `import-scan.mjs`：`decide.js` 贴着 600 行上限，
// 而那是自成一体的关注点。这里原样 re-export，外部（测试、校准脚本）的导入路径不变。
export {
  commandDeclarationHit,
  R_IMPORT,
  R_IMPORT_MULTILINE,
  R_INVOKE,
  WIN32_API,
  WIN32_APIS,
} from './import-scan.mjs'

// ⑥ 破解凭据的判据住在 `credential.js`（同一个理由：`decide.js` 贴着 600 行上限）。
import { CRACK_REASON, R_CRACK, decideCredential } from './credential.js'
export { CRACK_REASON, R_CRACK, decideCredential }

/**
 * ③ 那条逼它抢前台的脚本：`shoot-dsh.mjs` 与 `--window` 在 80 字符内相邻（两个方向）。
 *
 * 单独出现 `shoot-dsh.mjs`（默认走 CDP）是**允许**的：那条路不碰前台。
 *
 * **为什么还要求同一行出现 `node` / `node.exe`**（2026-11-27 收紧，全库 36915 条去重命令上
 * 由拦转放 3 条、由放转拦 0 条）：只有**真去跑它**才是危险动作，检索与写文档不算。
 * 旧写法只要两个词同时出现在一条命令里就拦，于是 `Select-String -Path tools\shoot-dsh.mjs
 * -Pattern '--window'`、以及 here-string 里写提交信息「禁止 tools/shoot-dsh.mjs --window」
 * 都被误伤（3 条）。加了 `node` 这个前置条件后，这几类文本不再进闸门，
 * 而 `node 'D:\...\shoot-dsh.mjs' --window`、`node.exe ... --window --force-window` 照拦。
 *
 * 两个分支都带同一个先行断言 `(?=[^\n]*\bnode...)`：它只在前瞻里找 `node`，故 `node`
 * 必须与 `shoot-dsh.mjs` / `--window` 落在**同一行**（`m` 标志让 `^` 认每个行首）。
 */
export const R_SHOOT_WINDOW =
  /^(?=[^\n]*\bnode(?:\.exe)?\b)[^\n]*shoot-dsh\.mjs[^\n]{0,80}--window|^(?=[^\n]*\bnode(?:\.exe)?\b)[^\n]*--window[^\n]{0,80}shoot-dsh\.mjs/mi

/**
 * ④-A 组：**连上了 DSH 自己的真渲染器**（`dsh-app://` 页面 / CDP 调试口 / 目标列表）。
 *
 * 单独出现**不拦**：读 `cdp-port.txt`、查 `/json/list` 是正经的只读排障动作。
 */
export const R_REAL_RENDERER_A = /dsh-app:\/\/|cdp-port|\/json\/list/i

/**
 * ④-B 组：**在驱动它**（DOM 点击 / 派发事件 / CDP 输入 / 求值）。
 *
 * 单独出现**不拦**：`Select-String -Pattern 'Runtime.evaluate'` 是检索。
 */
export const R_REAL_RENDERER_B = /\.click\(|dispatchEvent\(|Input\.dispatch|\.focus\(|scrollIntoView\(|Runtime\.evaluate/i

/** 指向 DSH **自己**那个渲染器的两个记号（不含 `/json/list`，那个谁都在用）。 */
export const R_DSH_RENDERER = /dsh-app:\/\/|cdp-port/i

/**
 * "这条命令自己起了一个浏览器"的记号（`shot_act` 就是这么干的：临时 profile + headless）。
 *
 * **为什么要它**：全库校准发现 11 条**误伤**——会话自起 `chrome --headless=new
 * --remote-debugging-port=9336 --user-data-dir=%TEMP%\...`，然后读**它自己**的
 * `/json/list`、对它自己那个 page 发 `Runtime.evaluate`。那根本不碰使用者的窗口
 * （headless + 临时 profile），而"自起 headless 里真点"正是铁律 7 推荐的做法。
 * 所以：**自起浏览器的命令，只有还提到 `dsh-app://` / `cdp-port` 时才拦**
 * （同时提到就意味着它其实在打 DSH 那个渲染器）。
 */
export const R_SELF_HEADLESS = /--headless|--user-data-dir|remote-debugging-port=/i

/** 只有这两个工具会驱动真桌面；其它工具（write / edit / grep / read …）按下面的门路 A 单独判。 */
export const SHELL_TOOLS = Object.freeze(['pwsh', 'bash'])

/** 会**落盘成脚本**的工具（门路 A 只对它们的 `content` / `new_string` 生效）。 */
export const WRITE_TOOLS = Object.freeze(['write', 'edit'])

/**
 * ⑤-A：写脚本时按扩展名闸门判定——只有这些扩展名会被当成"可执行脚本"。
 *
 * `.js` / `.mjs` / `.ts` / `.md` 一概不看：**同样的内容写成 `.js` 就放行**，
 * 因为那条路闸门看不见语义（会给改自己代码、写文档制造误伤）。
 */
export const WRITE_EXTS = Object.freeze([
  '.ps1', '.psm1', '.cmd', '.bat', '.vbs', '.vbe', '.cs', '.csx',
])

/** ⑤-B：命令行里被执行的脚本扩展名（比 A 多 `.sh` / `.bash`，因为 `bash x.sh` 也是执行）。 */
export const RUN_EXTS = Object.freeze([...WRITE_EXTS, '.sh', '.bash'])

/** 单个脚本最多看 512 KB：闸门是**同步**的，读整份大文件会拖住工具派发（超了截断判）。 */
export const SCRIPT_MAX_CHARS = 512 * 1024

// ⑤-B 用的声明位是**多行版** `R_IMPORT_MULTILINE`（真实 C# 的 `[DllImport(...)]` 与函数名不在
// 同一行，① 的同一行写法在文件内容上等于没上）。它连同"为什么命令文本上也启用"的实测记录
// 一起住在 `src/import-scan.mjs`。

/** 拒绝理由：模型可见，要写得让它**立刻改道**，而不是重试一遍。 */
export const DENIAL_REASON = [
  '拒绝：不许用 Win32 抢前台焦点 / 驱动真实鼠标键盘。',
  '',
  '原因：你在用 pwsh 内联 C# + user32.dll 做 SetForegroundWindow / SetCursorPos / mouse_event /',
  'shoot-dsh --window —— 这会抢走使用者的前台焦点并移动他的真实鼠标，已经投诉过两次。',
  '',
  '改成：',
  '- 截图看界面 → shot_live（连 CDP，0.7 秒，不抢焦点）/ shot_session（自起 headless）',
  '- 在后台真点按钮/打字/滚动 → shot_act（自起 headless，实测可见窗口 0 新增、前台焦点 0 变化）',
  '- 验日夜两档 → shot_act 的 {type:\'theme\',scheme:\'light\'|\'dark\'}',
  '- 读槽位/状态 → cordis_inspect_query',
  '',
  '在 headless 里点不到某个东西时，停下来说清卡点，一起找替代路径。',
].join('\n')

/**
 * ④ 的拒绝理由：**独立一份**，因为改道指引不同（不是"别抢焦点"，而是"别在真窗口里点"）。
 *
 * 模型看到要能立刻改道：截图 → `shot_live`；真要真点 → `shot_act`；只读诊断 → 照旧可以。
 */
export const REAL_RENDERER_REASON = [
  '拒绝：不许用 pwsh 连 DSH 自己的 CDP 调试口、在**使用者的真实窗口**里点东西。',
  '',
  '原因：命令里同时出现「连 dsh-app 渲染器」（cdp-port / /json/list / dsh-app://）与',
  '「驱动它」（.click( / dispatchEvent( / Input.dispatch / Runtime.evaluate）——',
  '这会在使用者正在看的界面上开覆盖层、点按钮，等于抢他的界面。',
  '',
  '改成：',
  '- 截图 → shot_live（连 CDP 拍照，只读，不点任何东西）',
  '- 需要真的点某个按钮看结果 → shot_act（自起 headless 里真实点击，零干扰）',
  '- 只读诊断 → 可以读 cdp-port 与 /json/list，但不要对 dsh-app 发 Runtime.evaluate 里的点击/输入',
].join('\n')

/** 命中的是哪条判据（写进日志与 `ui_guard_status`，便于事后复核）。 */
export const KIND = Object.freeze({
  IMPORT: 'win32-import',
  INVOKE: 'win32-call',
  SHOOT: 'shoot-dsh-window',
  REAL_RENDERER: 'real-renderer-drive',
  /** ⑤-A：把危险调用**写进**脚本文件（`.ps1` / `.cs` / …）。 */
  SCRIPT_WRITE: 'win32-script-write',
  /** ⑤-B：命令行**跑了一个**内容危险的脚本文件。 */
  SCRIPT_RUN: 'win32-script-run',
  /** ⑤-B 的兜底标记：脚本读不出来 / 不是文本（**放行**，只留痕）。 */
  SCRIPT_UNREADABLE: 'script-unreadable',
  /** ⑥：破解凭据（解密受保护的数据）。**只拦破解，不拦读/拷/生成/删**。 */
  CRACK: 'credential-crack',
})

/** 命中 ④ 时（脚本内容里连真渲染器 + 驱动它）用的改道指引与上面两份都不同。 */
function scriptRendererReason(file, verb) {
  return [
    `拒绝：要${verb}的脚本会连 DSH 自己的 CDP 调试口、在**使用者的真实窗口**里点东西。`,
    '',
    `原因：这条命令会${verb} ${file}，而那个文件里同时出现「连 dsh-app 渲染器」`,
    '（cdp-port / /json/list / dsh-app://）与「驱动它」（.click( / dispatchEvent( /',
    'Input.dispatch / Runtime.evaluate）——那会在使用者正在看的界面上开覆盖层、点按钮。',
    '',
    '改成：',
    '- 截图 → shot_live（连 CDP 拍照，只读，不点任何东西）',
    '- 需要真的点某个按钮看结果 → shot_act（自起 headless 里真实点击，零干扰）',
    '- 只读诊断 → 可以读 cdp-port 与 /json/list，但不要对 dsh-app 发 Runtime.evaluate 里的点击/输入',
  ].join('\n')
}

/**
 * ⑤-B 的拒绝理由（**脚本执行**那条）。
 *
 * 必须写出「哪条命令会跑哪个文件、文件里在调哪个 API」：只写"不许"，
 * 模型会换一条命令把同一个脚本再跑一遍。
 */
export function scriptRunReason(file, decision) {
  if (decision?.kind === KIND.REAL_RENDERER) return scriptRendererReason(file, '执行')
  const api = decision?.api ? decision.api : '被禁的 Win32 API'
  return [
    `拒绝：要执行的脚本里有 Win32 抢前台 / 真鼠标键盘调用（${api}）。`,
    '',
    `原因：这条命令会跑 ${file}，而那个文件里在用 user32.dll 的 SetForegroundWindow / SetCursorPos /`,
    'mouse_event 等 —— 会抢走使用者的前台焦点并移动他的真实鼠标（已投诉三次）。',
    '',
    '改成：截图用 shot_live；需要在后台真点/打字用 shot_act；不许写这类脚本再执行。',
  ].join('\n')
}

/**
 * ⑤-A 的拒绝理由（**写脚本**那条）：指向同一套替代方案，但说的是"写进去"这件事。
 */
export function scriptWriteReason(file, decision) {
  if (decision?.kind === KIND.REAL_RENDERER) return scriptRendererReason(file, '写入')
  const api = decision?.api ? decision.api : '被禁的 Win32 API'
  return [
    `拒绝：不许把 Win32 抢前台 / 真鼠标键盘调用写进脚本文件（${api}）。`,
    '',
    `原因：${file} 是会被执行的脚本（.ps1 / .cs 这类），里面出现 DllImport 声明或 [X]::${api}( 调用 ——`,
    '那几行迟早会被跑起来，跑起来就抢走使用者的前台焦点并移动他的真实鼠标（已投诉三次）。',
    '',
    '改成：截图用 shot_live；需要在后台真点/打字用 shot_act；不许写这类脚本再执行。',
  ].join('\n')
}

/**
 * 判定一次工具调用要不要拦。
 *
 * @param {{ name?: string, arguments?: object }} exec 宿主派发前的调用
 * @param {{ readFile?: (file: string) => string, env?: object }} [options] 门路 B 的**注入点**：
 *   `decide.js` 自己不碰盘、也不读 `process.env`；`index.js` 传 `readFileSync` 与 `process.env`，
 *   单测传桩函数。没有 reader 时不读文件（放行 + `notes` 里记一条 unresolved）。
 * @returns {{ action: 'allow', notes?: Array<object> }
 *   | { action: 'deny', reason: string, kind: string, api?: string }}
 */
export function decideUi(exec, options = {}) {
  if (!exec || typeof exec !== 'object') return { action: 'allow' }
  const tool = exec.name
  if (typeof tool !== 'string') return { action: 'allow' }

  const args = exec.arguments
  if (!args || typeof args !== 'object') return { action: 'allow' }

  if (SHELL_TOOLS.includes(tool)) {
    // 不是字符串就放行：那种调用要么工具自己会报错，要么根本不是命令。
    if (typeof args.command !== 'string' || args.command === '') return { action: 'allow' }
    // 先看命令本身（不读盘、不用 workdir），再看它要跑的那些脚本文件（门路 B）。
    const direct = decideCommand(args.command)
    if (direct.action === 'deny') return direct
    return scanScriptFiles(args.command, args.workdir, options)
  }

  if (WRITE_TOOLS.includes(tool)) return decideScriptWrite(tool, args)

  return { action: 'allow' }
}

/**
 * 判定一段 shell 命令（`decideUi` 的内核，单独导出便于校准脚本直接喂字符串）。
 *
 * @param {string} command
 * @returns {{ action: 'allow' } | { action: 'deny', reason: string, kind: string }}
 */
export function decideCommand(command) {
  if (typeof command !== 'string' || command === '') return { action: 'allow' }
  // ⑥ 先判：破解凭据（只认解密/绕过保护，不认读/拷/删）。
  const crack = decideCredential(command)
  if (crack.action === 'deny') return crack
  // 先判最具体的（shoot-dsh --window），再判 Win32 的两个位置。
  if (R_SHOOT_WINDOW.test(command)) {
    return { action: 'deny', reason: DENIAL_REASON, kind: KIND.SHOOT }
  }
  if (R_INVOKE.test(command)) {
    return { action: 'deny', reason: DENIAL_REASON, kind: KIND.INVOKE }
  }
  // ① 测两条：同一行版**无条件**保留（已有判据不许放松），多行版走文字汇收窄
  // （`commandDeclarationHit`）—— here-string 用真换行写 C# 声明是常见形态，同一行版跨不过去。
  if (R_IMPORT.test(command) || commandDeclarationHit(command)) {
    return { action: 'deny', reason: DENIAL_REASON, kind: KIND.IMPORT }
  }
  // ④ 必须**两组同时出现**才拦：只读诊断（只碰 cdp-port / /json/list）与
  // 只检索 B 组词（Select-String -Pattern 'Runtime.evaluate'）都不能误伤。
  if (R_REAL_RENDERER_A.test(command) && R_REAL_RENDERER_B.test(command)) {
    // 自起 headless 且完全没提 DSH 那个渲染器：那是"零干扰地自起浏览器干活"，不是抢界面。
    const selfLaunchedOnly = R_SELF_HEADLESS.test(command) && !R_DSH_RENDERER.test(command)
    if (!selfLaunchedOnly) {
      return { action: 'deny', reason: REAL_RENDERER_REASON, kind: KIND.REAL_RENDERER }
    }
  }
  return { action: 'allow' }
}

// --------------------------------------------------------------- ⑤ 门路 A：写脚本

/**
 * ⑤-A 的闸门：`write` 看 `content`、`edit` 看 `new_string`，只对**脚本扩展名**生效。
 *
 * 两道硬闸门：
 *   - 扩展名不在 `WRITE_EXTS` 里 → 一律放行（`.js` / `.md` 写同样的内容不算，那条路会误伤）；
 *   - `plugins/ui-guard/**` → 放行（否则改自己的代码、测试、README 会被自己拦住）。
 *
 * **不套 `R_SHOOT_WINDOW`**：那会拦住改 `tools/shoot-dsh.mjs` 本身。
 */
function decideScriptWrite(tool, args) {
  const file = typeof args.file_path === 'string' ? args.file_path : ''
  if (file === '') return { action: 'allow' }
  if (isUiGuardPath(file)) return { action: 'allow' }
  const ext = path.extname(file).toLowerCase()
  if (!WRITE_EXTS.includes(ext)) return { action: 'allow' }

  const payload = tool === 'edit' ? args.new_string : args.content
  if (typeof payload !== 'string' || payload === '') return { action: 'allow' }

  const decision = decideScript(payload)
  if (decision.action !== 'deny') return { action: 'allow' }
  return {
    action: 'deny',
    reason: scriptWriteReason(file, decision),
    kind: KIND.SCRIPT_WRITE,
    api: decision.api ?? '',
    path: file,
  }
}

/**
 * `plugins/ui-guard/**` 的白名单（闸门自己的代码、测试、README 不许被自己拦）。
 *
 * 判据是**路径里出现 `plugins/ui-guard/` 这一段**（两种斜杠、大小写都不敏感）：
 * 相对路径 `plugins/ui-guard/src/decide.js` 与绝对路径 `D:\repo\plugins\ui-guard\...` 都命中。
 */
export function isUiGuardPath(file) {
  const normalized = String(file).replace(/\\/g, '/').toLowerCase()
  return /(^|\/)plugins\/ui-guard(\/|$)/.test(normalized)
}

// --------------------------------------------------------------- ⑤ 门路 B：跑脚本

/**
 * 判定一段**脚本内容**（纯函数：不读盘、不知道路径）。
 *
 * 命中顺序与 `decideCommand` 一致：调用位 → 声明位 → ④；返回 `{ action, kind, api }`，
 * 由调用方（`scanScriptFiles` / `decideScriptWrite`）补上路径与理由。
 *
 * **`R_SHOOT_WINDOW` 故意不在这里**：写文档/改 `tools/shoot-dsh.mjs` 本身不该被文件内容拦住。
 */
export function decideScript(content) {
  if (typeof content !== 'string' || content === '') return { action: 'allow' }
  // ⑥ 写进脚本的破解代码同样拦（与命令行走同一条判据）。
  const crack = decideCredential(content)
  if (crack.action === 'deny') return crack

  const invoke = R_INVOKE.exec(content)
  if (invoke) return { action: 'deny', kind: KIND.INVOKE, api: apiOf(invoke) }

  const imported = R_IMPORT_MULTILINE.exec(content)
  if (imported) return { action: 'deny', kind: KIND.IMPORT, api: apiOf(imported) }

  // ④ 对脚本内容同样成立：一个 `.ps1` / `.cs` 里同时有「连 dsh-app」与「驱动它」，
  // 跑起来就是那条真机事故（内联 JS 换了个存放处，不是另一种动作）。
  // 与 `decideCommand` 保持同一处收窄：自起 headless 且不提 DSH 那个渲染器 → 不算。
  if (R_REAL_RENDERER_A.test(content) && R_REAL_RENDERER_B.test(content)) {
    const selfLaunchedOnly = R_SELF_HEADLESS.test(content) && !R_DSH_RENDERER.test(content)
    if (!selfLaunchedOnly) return { action: 'deny', kind: KIND.REAL_RENDERER, api: '' }
  }

  return { action: 'allow' }
}

/** 取捕获组里的 API 名（规则 ① 的旧式正则没有捕获组，返回空串即可）。 */
function apiOf(match) {
  return match && typeof match[1] === 'string' ? match[1] : ''
}

/** `-File <p>`：PowerShell 的脚本执行参数（`pwsh -File x.ps1`）。 */
const R_ARG_FILE = /(?:^|[\s;&|(])-file\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))/gi

/** `& <p>` / `. <p>`：调用运算符与点源（`. .\x.ps1` / `& $p`）。 */
const R_ARG_AMP = /(?:^|[\s;&|(])[.&]\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))/g

/** `bash <p.sh>` / `sh x.sh`（允许夹在中间的解释器开关，如 `bash -x x.sh`）。 */
const R_ARG_BASH = /(?:^|[\s;&|(])(?:bash|sh|zsh|dash)\s+(?:-[A-Za-z-]+\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))/g

/** `Add-Type -Path <p.cs>`。 */
const R_ARG_ADDTYPE = /Add-Type\b[^;&|\n]*?-\s*path\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))/gi

/**
 * ⑤-B 的抽取：从一条 shell 命令里抠出**会被执行**的脚本路径（纯函数）。
 *
 * 认这几种形态：`-File <p>`、`-Path <p>`（仅 `Add-Type` 的上下文）、`& <p>`、`. <p>`、
 * `powershell ... -File`、`bash <p.sh>`。
 *
 * **`-Path` 只认 `Add-Type`**：`Select-String -Path x.mjs`、`Get-Content -Path x.ps1`
 * 是**读**不是**跑**，放进抽取器就会因为内容危险去拦一条只读命令（误伤）。
 * 其余形态一律要求扩展名落在 `RUN_EXTS` 里；`-File` 例外——那本身就是"执行"。
 *
 * 返回值可能是变量（`& $p`）：**抽取器不解析变量**，交给 `resolveScriptPath` 判"解析不到"。
 */
export function extractScriptPaths(command) {
  if (typeof command !== 'string' || command === '') return []
  const found = []
  const seen = new Set()
  const push = (raw, requireExt) => {
    if (typeof raw !== 'string') return
    const value = raw.trim().replace(/^["']/, '').replace(/["']$/, '')
    if (value === '' || seen.has(value)) return
    // 变量（`& $p`）没有扩展名也照样收：它有意义的地方是"记一条 unresolved"，
    // 而不是被扩展名闸门悄悄丢掉（静默漏掉等于闸门不知道自己在放什么）。
    const isVariable = value.startsWith('$') || value.startsWith('%') || value.startsWith('(')
    if (requireExt && !isVariable && !RUN_EXTS.includes(path.extname(value).toLowerCase())) return
    seen.add(value)
    found.push(value)
  }

  for (const m of command.matchAll(R_ARG_FILE)) push(m[1] ?? m[2] ?? m[3], false)
  for (const m of command.matchAll(R_ARG_ADDTYPE)) push(m[1] ?? m[2] ?? m[3], true)
  for (const m of command.matchAll(R_ARG_AMP)) push(m[1] ?? m[2] ?? m[3], true)
  for (const m of command.matchAll(R_ARG_BASH)) {
    const value = m[1] ?? m[2] ?? m[3]
    // `bash -c "..."`：开关后面跟的是内联脚本正文，不是文件路径。
    if (typeof value === 'string' && value.startsWith('-')) continue
    push(value, true)
  }
  return found
}

/**
 * 明确可展开的环境变量记号（**固定表**，不做任意求值、不跑 shell）。
 *
 * 为什么要这张表：全库实测里"落盘危险脚本 → 后来去跑它"**最常见的写法是
 * `& "$env:TEMP\x.ps1"` / `Add-Type -Path "$env:TEMP\dshw.cs"`**（`$env:TEMP` 存路径）。
 * 若把带 `$` 的路径一律当"解析不到"，这条门路在真实语料上等于 0 命中。
 * 这些记号的值是确定的（同一个进程的用户 TEMP），展开它**不是猜 cwd**。
 */
export const ENV_TOKENS = Object.freeze([
  ['$env:TEMP', 'TEMP'],
  ['$env:TMP', 'TEMP'],
  ['$env:USERPROFILE', 'USERPROFILE'],
  ['$env:LOCALAPPDATA', 'LOCALAPPDATA'],
  ['$env:APPDATA', 'APPDATA'],
  ['%TEMP%', 'TEMP'],
  ['%TMP%', 'TEMP'],
  ['%USERPROFILE%', 'USERPROFILE'],
  ['%LOCALAPPDATA%', 'LOCALAPPDATA'],
  ['%APPDATA%', 'APPDATA'],
])

/** 把固定表里的环境变量记号换成值（`env` 没注入就原样返回 → 后面按"解析不到"处理）。 */
export function expandKnownVariables(raw, env) {
  if (typeof raw !== 'string' || raw === '') return raw
  if (!env || typeof env !== 'object') return raw
  let value = raw
  for (const [token, key] of ENV_TOKENS) {
    const replacement = env[key]
    if (typeof replacement !== 'string' || replacement === '') continue
    const pattern = new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
    value = value.replace(pattern, replacement)
  }
  return value
}

/**
 * ⑤-B 的路径解析：**只用 `arguments.workdir`**（闸门里没有 cwd，不许猜）。
 *
 * 展开顺序：固定表里的环境变量（`$env:TEMP` / `%TEMP%`）→ 还是带变量就"解析不到"。
 * 相对路径且没有 `workdir` → `null`（= 解析不到，放行 + 记 `unresolved`）；
 * 剩下的变量（`$p` / `$env:FOO` / 命令替换）与 `~` → 同样 `null`，不猜。
 */
export function resolveScriptPath(raw, workdir, env) {
  if (typeof raw !== 'string') return null
  const value = expandKnownVariables(raw.trim().replace(/^["']/, '').replace(/["']$/, ''), env)
  if (value === '') return null
  // 变量 / 命令替换 / 家目录缩写：展开不了就不猜。
  if (/[$%]/.test(value) || value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return null
  const absolute = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
  if (absolute) return path.normalize(value)
  if (typeof workdir === 'string' && workdir.trim() !== '') return path.resolve(workdir.trim(), value)
  return null
}

/**
 * ⑤-B：把命令里要跑的脚本读出来再判。
 *
 * 三条硬规矩：
 *   - **只读 `arguments.workdir`**：不做 cwd 猜测，解析不到就 `unresolved` + 放行；
 *   - **读失败 / 不存在 → 放行**：沿用"内部异常一律放行"的约定，只记一条 error 日志；
 *   - **最多看 512 KB**：闸门是同步的，不能让它在大文件上卡住工具派发。
 */
function scanScriptFiles(command, workdir, options) {
  const candidates = extractScriptPaths(command)
  if (candidates.length === 0) return { action: 'allow' }

  const readFile = options?.readFile
  const notes = []
  for (const raw of candidates) {
    const file = resolveScriptPath(raw, workdir, options?.env)
    if (file === null) {
      notes.push({ type: 'unresolved', path: raw, msg: `脚本路径解析不到，本次放行：${raw}` })
      continue
    }
    if (typeof readFile !== 'function') {
      notes.push({
        type: 'unresolved',
        path: file,
        msg: `闸门没有注入 readFile，跳过脚本内容检查（本次放行）：${file}`,
      })
      continue
    }
    let content
    try {
      content = readFile(file)
    } catch (error) {
      notes.push({
        type: 'error',
        kind: KIND.SCRIPT_UNREADABLE,
        path: file,
        msg: `读脚本失败，本次放行：${file} —— ${String(error?.message ?? error)}`,
      })
      continue
    }
    if (typeof content !== 'string') {
      notes.push({
        type: 'error',
        kind: KIND.SCRIPT_UNREADABLE,
        path: file,
        msg: `读脚本拿到的不是文本，本次放行：${file}`,
      })
      continue
    }
    if (content.length > SCRIPT_MAX_CHARS) {
      notes.push({ type: 'info', path: file, msg: `脚本超过 512 KB，只判前 512 KB：${file}` })
    }
    const decision = decideScript(content.slice(0, SCRIPT_MAX_CHARS))
    if (decision.action === 'deny') {
      return {
        action: 'deny',
        reason: scriptRunReason(file, decision),
        kind: KIND.SCRIPT_RUN,
        api: decision.api ?? '',
        path: file,
      }
    }
  }
  return notes.length > 0 ? { action: 'allow', notes } : { action: 'allow' }
}
