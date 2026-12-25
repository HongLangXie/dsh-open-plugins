/**
 * Win32 的**声明位与调用位**扫描（`decide.js` 的内部模块，纯函数、零依赖）。
 *
 * 为什么单独一个文件：`decide.js` 已经贴着 600 行上限，而这一族规则（API 名单 + 三个正则 +
 * 命令文本上的收窄）是自成一体的关注点。`decide.js` 从这里 import 并原样 re-export，
 * 所以外部（测试、校准脚本）的导入路径不变。
 *
 * ## 拦的是**位置**，不是"命令里出现某个 API 名"
 *
 *   - 声明位（①）：`[DllImport(...)]` 之后跟着被禁 API —— 同一行（`R_IMPORT`），或跨行
 *     （`R_IMPORT_MULTILINE`）。这是真的在写 P/Invoke。
 *   - 调用位（②）：`[Win32]::SetCursorPos(` —— 这是真的在调。
 *
 * 于是一整类正常命令不会被误伤：只提 API 名的检索 / 文档 / 提交信息。
 */

/**
 * 被禁的 Win32 API（与仓库 AGENTS.md 铁律 7 同一份名单）。
 *
 * **只此一份**：调用方不要手写第二份（`WIN32_API` 就是由它拼出来的）。
 */
export const WIN32_APIS = Object.freeze([
  'SetForegroundWindow',
  'SetCursorPos',
  'mouse_event',
  'SendInput',
  'keybd_event',
  'AttachThreadInput',
  'BringWindowToTop',
  'SwitchToThisWindow',
  'ShowWindow',
])

/** 拼进正则的 API 名单（`|` 分隔；调用方不要手写第二份）。 */
export const WIN32_API = WIN32_APIS.join('|')

/**
 * ① 声明位（**同一行**版）：`[DllImport("user32.dll")] ... <API>` 在同一行。
 *
 * `[^\n]*` 保证**不跨行**：文档里常见的
 * "`[DllImport]` 声明" 与下一行的说明文字不会被拼起来误判。
 */
export const R_IMPORT = new RegExp(
  `\\[\\s*DllImport\\s*\\([^)]*\\)[^\\n]*\\b(?:${WIN32_API})\\b`,
  'i',
)

/**
 * ② 调用位：加载类上的静态调用 `[M]::SetCursorPos(`。
 *
 * 带一个捕获组：`R_INVOKE.exec(...)[1]` 是**命中的那个 API 名**（拒绝理由里要写它，
 * 模型才知道自己写的是哪一个）。匹配语义与捕获组无关，`test()` 行为不变。
 */
export const R_INVOKE = new RegExp(
  `\\[\\s*[A-Za-z_]\\w*\\s*\\]\\s*::\\s*(${WIN32_API})\\s*\\(`,
)

/**
 * ① 声明位（**多行**版）：`DllImport(` 之后 400 字符内出现被禁 API 名。
 *
 * 为什么需要它：真实 C# 是
 *
 *     [DllImport("user32.dll")]
 *     public static extern bool SetCursorPos(int x, int y);
 *
 * 声明与函数名**不在同一行**，`R_IMPORT` 的 `[^\n]*` 抓不到这种写法。
 *
 * **脚本内容上（⑤-B / ⑤-A）本机实测（39 次落盘的危险脚本内容，2026-12-02）**：38 次是
 * PowerShell here-string 里 `[DllImport("user32.dll")] public static extern ...` **写成同一行**，
 * `R_IMPORT` 本来也命中；**0 次**是上面那种多行声明形态。也就是说多行版在那份语料上是
 * **零新增、零误伤**的保险，不是主力——别把"`R_IMPORT` 在文件内容上完全不管用"当成实测结论
 * （那是没测就下的判断）。
 *
 * **命令文本上也启用（2026-12-02）**：`decideCommand` 原先只测 `R_IMPORT`，于是 here-string
 * 用**真换行**写的声明被放行；只声明不调用（先 `Set-Content` 落一个 `.cs`、下一步再
 * `Add-Type -Path` 它）时 ② 也兜不住 —— 那是结构上的真缺口。全库 40987 条去重命令复测：
 * 新增命中 **0 条**（这形态还没在这台机器上用过），属于零误伤的保险。
 * 命令文本上多走一道**文字汇收窄**（见 `commandDeclarationHit`）。
 *
 * 400 字符是"一条 extern 声明连同它的注释/属性"的典型长度：够覆盖多行声明，
 * 又不会把同一文件里相隔很远的两个 win32 块拼起来。捕获组 = 命中的 API 名。
 */
export const R_IMPORT_MULTILINE = new RegExp(
  `\\[\\s*DllImport\\s*\\([\\s\\S]{0,400}?\\b(${WIN32_API})\\b`,
  'i',
)

/**
 * 文字汇：这条命令只是把这段声明**当文字搬走**（提交信息 / 文档 / 纯文本），它不会被编译。
 *
 * 依据是实测的三条正常形态（语料外合成样本）：提交信息里贴这段、文档段落里贴这段、
 * 自测 harness 把样本塞进 `node -e`。前两条只写文字，收窄掉；第三条仍算命中（见 README
 * 「已知代价」那一节——那是结构上真命中、意图上是自测，不藏也不当误伤计数）。
 */
const R_TEXT_SINK = /COMMIT_MSG|COMMIT_EDITMSG|\bgit\b[^\n]*\bcommit\b|\.(?:md|markdown|txt|rst)\b/i

/** 同一条命令里**还在写可执行脚本**：那"文字汇"就不是放行的理由了（落盘的 `.cs` 迟早被跑）。 */
const R_EXEC_SINK = /\.(?:ps1|psm1|cs|csx|cmd|bat|vbs|vbe|sh|bash)\b/i

/** 命令里出现 `Add-Type` = 这份声明是喂给运行时的，不是文字。 */
const R_ADD_TYPE = /\bAdd-Type\b/i

/**
 * 命令文本上的声明位判定（`decideCommand` 用）= 多行版 + **文字汇收窄**。
 *
 * 收窄只放一类：把这段声明**搬去提交信息 / 文档 / 纯文本**，且同一条命令里既没在写
 * 可执行脚本（`.ps1` / `.cs` / `.sh` …）、也没有 `Add-Type` —— 那种命令不可能编译或执行它。
 *
 * **同一行版（`R_IMPORT`）不经过这里**：`decideCommand` 仍然无条件测它。已有判据不许放松
 * （放松就会出现"由拦转放"，那是闸门变弱，不是收窄）。
 */
export function commandDeclarationHit(command) {
  if (typeof command !== 'string' || command === '') return false
  if (!R_IMPORT_MULTILINE.test(command)) return false
  if (R_ADD_TYPE.test(command) || R_EXEC_SINK.test(command)) return true
  return !R_TEXT_SINK.test(command)
}
