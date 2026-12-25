/**
 * 判据① 的**多行版**：命令文本里 here-string 用真换行写 C# 声明也算声明位。
 *
 * 为什么单独一个文件：`test/ui-guard.test.mjs` 已经 559 行、贴着仓库 600 行上限（README 1.3 第 3 条），
 * 这一族用例（缺口 3 条 + 放行 5 条 + 已知代价 1 条）自成一题，拆出来两个文件都在限内。
 * 跑法不变：`cd plugins/ui-guard && node --test test/*.test.mjs`。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  commandDeclarationHit,
  decideUi,
  KIND,
  R_IMPORT,
  R_IMPORT_MULTILINE,
} from '../src/decide.js'

/** 只关心"拦不拦 + 哪条判据"，理由文本不逐字比。 */
function kindsOf(exec) {
  const decision = decideUi(exec)
  return decision.action === 'deny' ? decision.kind : 'allow'
}

/**
 * 真实绕过形态：**声明与函数名真的分两行**（here-string 里照 C# 的正常写法）。
 *
 * 为什么以前放过去了：`R_IMPORT` 的 `[^\n]*` 跨不过换行；`R_INVOKE` 只在**有调用**时兜底。
 * 只声明不调用（或先落盘 `.cs` 再 `Add-Type -Path` 它）时 ① ② 都看不见。
 */
const HERE_STRING_DECL = [
  "$sig = @'",
  '[DllImport("user32.dll")]',
  'public static extern bool SetCursorPos(int x, int y);',
  "'@",
  'Add-Type -MemberDefinition $sig -Name W -Namespace N',
].join('\n')

test('①多行 正例 1：here-string 真换行声明 + SetCursorPos → 拦（win32-import）', () => {
  assert.equal(R_IMPORT.test(HERE_STRING_DECL), false, '前提：① 的同一行版在这份文本上确实不命中')
  assert.equal(R_IMPORT_MULTILINE.test(HERE_STRING_DECL), true, '多行版必须命中')
  assert.equal(commandDeclarationHit(HERE_STRING_DECL), true)
  const decision = decideUi({ name: 'pwsh', arguments: { command: HERE_STRING_DECL } })
  assert.equal(decision.action, 'deny')
  assert.equal(decision.kind, KIND.IMPORT)
  assert.match(decision.reason, /shot_live/)
})

test('①多行 正例 2：[DllImport] 换行后跟 mouse_event → 拦', () => {
  const command = [
    '$sig = @"',
    '[DllImport("user32.dll")]',
    'public static extern void mouse_event(uint f, int x, int y, uint d, int e);',
    '"@',
    'Add-Type -MemberDefinition $sig -Name M -Namespace N',
  ].join('\n')
  assert.equal(R_IMPORT.test(command), false, '前提：同一行版不命中')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.IMPORT)
})

test('①多行 正例 3：只声明不调用、把声明落成一个 .cs（下一步 Add-Type -Path 它）→ 仍拦', () => {
  // 这条是"纯多行版 vs 要求同命令有 Add-Type"的分水岭：那种收窄会漏掉它，所以没收那条路。
  const command = [
    "$cs = @'",
    '[DllImport("user32.dll")]',
    'public static extern bool SetForegroundWindow(IntPtr h);',
    "'@",
    'Set-Content -Path C:\\tmp\\w.cs -Value $cs',
  ].join('\n')
  assert.equal(/\bAdd-Type\b/.test(command), false, '前提：这条命令里没有 Add-Type')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.IMPORT)
})

test("①多行 反例 1：Select-String -Pattern '[DllImport' 检索 → 放行（只是在搜字符串）", () => {
  const command = "Select-String -Path plugins\\ui-guard\\README.md -Pattern '[DllImport' -Context 0,3"
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
  assert.equal(
    kindsOf({ name: 'pwsh', arguments: { command: "rg -n 'DllImport|SetCursorPos' plugins/ui-guard" } }),
    'allow',
  )
})

test('①多行 反例 2：提交信息里贴这段（写 COMMIT_MSG，没在写脚本、没有 Add-Type）→ 放行', () => {
  const command = [
    '$msg = @"',
    '本次修复：把 [DllImport("user32.dll")]',
    'public static extern bool SetCursorPos(int x, int y); 这种跨行声明也要拦。',
    '"@',
    'Set-Content -Path .git/COMMIT_MSG -Value $msg',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
  // `git commit -m` 也是一种文字汇（同样是写文字，不会被编译）。
  const viaM = [
    'git commit -m "fix: 跨行 [DllImport("user32.dll")]',
    'public static extern bool SetCursorPos(...) 也要拦"',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command: viaM } }), 'allow')
})

test('①多行 反例 3：文档段落里贴这段（写 .md）→ 放行', () => {
  const command = [
    'Set-Content -Path docs\\design\\ui-guard.md -Value @"',
    '[DllImport("user32.dll")]',
    'public static extern bool SetCursorPos(int x, int y);',
    '"@',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('①多行 反例 4：文字汇里**同时**还写可执行脚本 → 收窄不成立，拦（堵住"借文档通道夹带"）', () => {
  const command = [
    'Set-Content -Path notes.md -Value "改法见下"',
    "$cs = @'",
    '[DllImport("user32.dll")]',
    'public static extern bool SetCursorPos(int x, int y);',
    "'@",
    'Set-Content -Path C:\\tmp\\w.cs -Value $cs',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.IMPORT)
})

test('①多行 反例 5：同一行版**不经过**收窄（已有判据不许放松 → 由拦转放必须是 0）', () => {
  // 同一行声明即使在写提交信息里也照拦：留着这条，是为了钉住"收窄只作用于新增的多行版"。
  const sameLine =
    '$msg = "[DllImport(""user32.dll"")] public static extern bool SetCursorPos(int x, int y);"; Set-Content -Path .git/COMMIT_MSG -Value $msg'
  assert.equal(R_IMPORT.test(sameLine), true, '前提：同一行版命中')
  assert.equal(commandDeclarationHit(sameLine), false, '多行版+收窄会放它')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command: sameLine } }), KIND.IMPORT, '但同一行版仍然无条件拦')
})

test('①多行 已知代价 1：自测 harness 把样本正文塞进命令（node -e 传 argv）→ 拦，如实钉住', () => {
  // 结构上真命中、意图上是自测：不算误伤，但也不藏着——它是这条判据的已知代价。
  const command = [
    'node -e "console.log(process.argv[1].length)" \'[DllImport("user32.dll")]',
    'public static extern bool SetCursorPos(int x, int y);\'',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.IMPORT)
})

test('①多行 附加：不碰盘、只判文本；空串 / 非字符串一律放行', () => {
  assert.equal(commandDeclarationHit(''), false)
  assert.equal(commandDeclarationHit(42), false)
  assert.equal(commandDeclarationHit('git status'), false)
})
