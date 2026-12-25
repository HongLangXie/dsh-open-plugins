/**
 * ui-guard 判定规则的单元测试：正例（该拦的必须拦住）+ 反例（不该拦的一条都不许误伤）。
 *
 * 跑法：`cd plugins/ui-guard && node --test test/ui-guard.test.mjs`
 *
 * 为什么反例与正例同等重要：这套规则的真机校准结论是"700 条里命中 36 条该拦的、
 * 检索类误伤 0 条"。误伤一次，模型就会开始"想办法绕过"，闸门形同虚设；
 * 所以每一条反例都对应一种真实出现过的命令形态。
 */
import assert from 'node:assert/strict'
import test from 'node:test'


import {
  decideCommand,
  decideScript,
  decideUi,
  extractScriptPaths,
  isUiGuardPath,
  KIND,
  R_IMPORT,
  R_IMPORT_MULTILINE,
  R_INVOKE,
  R_REAL_RENDERER_A,
  R_REAL_RENDERER_B,
  R_SHOOT_WINDOW,
  resolveScriptPath,
  SCRIPT_MAX_CHARS,
  WRITE_EXTS,
} from '../src/decide.js'

/** 只关心"拦不拦 + 哪条判据"，理由文本不逐字比（改措辞不该让测试红）。 */
function kindsOf(exec) {
  const decision = decideUi(exec)
  return decision.action === 'deny' ? decision.kind : 'allow'
}

/**
 * 门路 B 用的注入 reader：把"路径 → 内容"做成一张表（键大小写不敏感），
 * 表里没有就抛 ENOENT —— 模拟"文件不存在"，闸门按约定放行。
 */
function readMap(map) {
  return (file) => {
    const key = String(file).toLowerCase()
    for (const [k, v] of Object.entries(map)) {
      if (k.toLowerCase() === key) return v
    }
    throw new Error(`ENOENT: no such file or directory, open '${file}'`)
  }
}

/** 带 readFile 注入的"拦不拦"。 */
function kindsWith(exec, options) {
  const decision = decideUi(exec, options)
  return decision.action === 'deny' ? decision.kind : 'allow'
}

// ---------------------------------------------------------------- 正例 8 条

test('正例 1：DllImport 声明 + 同行调用 SetForegroundWindow → 拦', () => {
  const command = [
    '$sig = \'[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);\'',
    'Add-Type -MemberDefinition $sig -Name W -Namespace N',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.IMPORT)
})

test('正例 2：只有调用位 [Win32]::SetCursorPos( → 拦（不需要出现 DllImport）', () => {
  const command = '[Win32]::SetCursorPos(400, 300)'
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.INVOKE)
})

test('正例 3：shoot-dsh.mjs --window → 拦', () => {
  const command = 'node D:\\repo\\tools\\shoot-dsh.mjs --window --out C:\\tmp\\a.png'
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.SHOOT)
})

test('正例 4：bash 版同样拦（工具名是 bash 也生效）', () => {
  const command = 'pwsh -c "[User32]::mouse_event(0x02, 0, 0, 0, 0)"'
  assert.equal(kindsOf({ name: 'bash', arguments: { command } }), KIND.INVOKE)
})

test('正例 5：大小写 / 空格变体 → 拦（[USER32] :: SetCursorPos ( 带空格）', () => {
  const command = '[USER32] :: SetCursorPos ( 10 , 20 )'
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.INVOKE)
})

test('正例 6：ShowWindow( 调用 → 拦', () => {
  const command = '[Native]::ShowWindow($h, 5)'
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.INVOKE)
})

test('正例 7：DllImport + mouse_event 声明 → 拦', () => {
  const command = '[DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, int e);'
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.IMPORT)
})

test('正例 8：DllImport 大小写变体 + 空格（[ dllimport ( "user32.dll" ) ] ... SendInput）→ 拦', () => {
  const command = '[ dllimport ( "user32.dll" ) ] static extern uint SendInput(uint n, void* p, int s);'
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.IMPORT)
})

// ---------------------------------------------------------------- 反例 6 条

test('反例 1：Select-String 检索 API 名（只是搜字符串）→ 放行', () => {
  const command = "Get-ChildItem plugins -Recurse -File | Select-String -Pattern 'SetCursorPos' -List"
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('反例 2：提交信息 / 文档里列举禁令 → 放行', () => {
  const command = [
    '$msg = @"',
    '仓库：AGENTS.md 重写铁律 7（禁止 SetForegroundWindow / SetCursorPos / mouse_event /',
    'SendInput / keybd_event / ShowWindow / AttachThreadInput / BringWindowToTop / SwitchToThisWindow）',
    '"@',
    'Set-Content -Path .git/COMMIT_MSG -Value $msg',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('反例 3：普通 git status → 放行', () => {
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command: 'git status -sb' } }), 'allow')
})

test('反例 4：write / edit 工具完全不看 command 字段 → 放行', () => {
  const command = 'const s = "[User32]::SetCursorPos(1,2)"'
  assert.equal(kindsOf({ name: 'write', arguments: { file_path: 'a.js', content: command } }), 'allow')
  assert.equal(kindsOf({ name: 'edit', arguments: { file_path: 'a.js', old_string: 'a', new_string: command } }), 'allow')
})

test('反例 5：grep 工具检索（参数里带 API 名）→ 放行', () => {
  assert.equal(kindsOf({ name: 'grep', arguments: { pattern: 'SetForegroundWindow|SetCursorPos', path: 'plugins' } }), 'allow')
})

test('反例 6：command 不是字符串（对象 / 数字 / 缺字段 / 空串）→ 放行', () => {
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command: { cmd: '[User32]::SetCursorPos(1,2)' } } }), 'allow')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command: 42 } }), 'allow')
  assert.equal(kindsOf({ name: 'pwsh', arguments: {} }), 'allow')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command: '' } }), 'allow')
})

// ---------------------------------------------------------------- 附加 3 条（规则本身的性质）

test('附加 1：单独 shoot-dsh.mjs（默认走 CDP，不带 --window）→ 放行', () => {
  const command = 'node tools/shoot-dsh.mjs --list'
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('附加 2：--window 与 shoot-dsh.mjs 相隔超过 80 字符 → 不算那条脚本，放行', () => {
  const filler = 'x'.repeat(120)
  const command = `node tools/shoot-dsh.mjs ${filler} --window`
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('附加 3：正则常量可单独导出用于校准脚本，且拒绝理由是模型可见的改道指引', () => {
  assert.ok(R_IMPORT instanceof RegExp)
  assert.ok(R_INVOKE instanceof RegExp)
  assert.ok(R_SHOOT_WINDOW instanceof RegExp)
  const decision = decideCommand('[User32]::SetCursorPos(0,0)')
  assert.equal(decision.action, 'deny')
  assert.match(decision.reason, /shot_live/)
  assert.match(decision.reason, /shot_act/)
  assert.equal(decideCommand('git status').action, 'allow')
})

// ------------------------------------------- 规则③ 收紧（2026-11-27，全库复核出的 3 条误伤）

test('收紧 1：Select-String 检索脚本内容（提到 shoot-dsh.mjs 与 --window，但没有 node）→ 放行', () => {
  const command = "Select-String -Path tools\\shoot-dsh.mjs -Pattern '--window'"
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('收紧 2：路径存在变量里再检索（$p=...; Select-String -Path $p -Pattern ...）→ 放行', () => {
  const command = "$p='D:\\x\\tools\\shoot-dsh.mjs'; Select-String -Path $p -Pattern '--window|--list'"
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('收紧 3：真去跑它 —— node <绝对路径>\\shoot-dsh.mjs --window → 仍然拦（收紧不等于放水）', () => {
  const command = "node 'D:\\DeepSeekHarness-plug-in\\deep-seek-harness-plug-in\\tools\\shoot-dsh.mjs' --window"
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.SHOOT)
})

test('收紧 4：node.exe + 跟在后面的另一个 --force-window 变体 → 仍然拦', () => {
  const command = 'node.exe tools\\shoot-dsh.mjs --window --force-window'
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.SHOOT)
})

test('收紧 5：here-string 写提交信息里列举禁令（提到 shoot-dsh.mjs --window，没有 node）→ 放行', () => {
  const command = [
    '$msg = @"',
    '仓库：禁止 SetForegroundWindow / SetCursorPos / mouse_event；',
    '也禁止 tools/shoot-dsh.mjs --window。',
    '"@',
    'Set-Content -Path .git/COMMIT_MSG -Value $msg',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('收紧 6：node 与 shoot-dsh.mjs --window 不同行 → 放行（要求同一行才拦）', () => {
  const command = ['node tools/check-docs.mjs', 'Select-String -Path tools\\shoot-dsh.mjs -Pattern --window'].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

// ------------------------------------------- 规则④（2026-12-02，连真渲染器并驱动它）

test('④ 正例 1：今早那条命令的特征缩样（cdp-port + /json/list + dsh-app:// + .click() → 拦', () => {
  const command = [
    '$js = @"',
    "const fs = require('node:fs')",
    "const port = fs.readFileSync('C:/Users/x/.dsh/webview/cdp-port.txt','utf8').trim()",
    'http.get(`http://127.0.0.1:${port}/json/list`, (r) => {',
    "  const page = list.find(t => t.type === 'page' && String(t.url).startsWith('dsh-app://'))",
    '  const ws = new WebSocket(page.webSocketDebuggerUrl)',
    "  ev(`(() => { const p = document.querySelector('[data-dsh-x]'); if (p) p.click(); return 1 })()`)",
    '})',
    '"@',
    'node -e $js',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.REAL_RENDERER)
})

test('④ 正例 2：Runtime.evaluate 里做 document.querySelector(...).click() → 拦', () => {
  const command = [
    'node -e "',
    "const port = fs.readFileSync('C:/Users/x/.dsh/webview/cdp-port.txt','utf8').trim()",
    "const list = JSON.parse(await get('/json/list'))",
    "const page = list.find(t => String(t.url).startsWith('dsh-app://'))",
    "await send('Runtime.evaluate', { expression: \"document.querySelector('[data-dsh-lvgl-tab-btn=code]').click()\" })",
    '"',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.REAL_RENDERER)
})

test('④ 正例 3：CDP Input.dispatch + /json/list（派发真实鼠标事件）→ 拦', () => {
  const command = "node cdp.js --target $(curl -s http://127.0.0.1:62049/json/list) --send '{\"method\":\"Input.dispatchMouseEvent\"}'"
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.REAL_RENDERER)
})

test('④ 正例 4：bash 版 dsh-app:// + dispatchEvent( → 拦（工具名 bash 也生效）', () => {
  const command = "node -e \"ev(\\\"document.querySelector('.x').dispatchEvent(new MouseEvent('click'))\\\")\" // dsh-app:// page"
  assert.equal(kindsOf({ name: 'bash', arguments: { command } }), KIND.REAL_RENDERER)
})

test('④ 正例 5：只 .focus( 也是驱动（cdp-port + 聚焦真窗口控件）→ 拦', () => {
  const command = ["node -e \"const p=fs.readFileSync(process.env.HOME+'/.dsh/webview/cdp-port.txt'); ev('document.querySelector(\\'#q\\').focus()')\""].join('')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.REAL_RENDERER)
})

test('④ 反例 1：只读 cdp-port（Get-Content ... cdp-port.txt）→ 放行', () => {
  const command = 'Get-Content C:\\Users\\x\\.dsh\\webview\\cdp-port.txt'
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('④ 反例 2：只读 /json/list（Invoke-RestMethod 目标列表）→ 放行', () => {
  const command = 'Invoke-RestMethod http://127.0.0.1:62049/json/list'
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('④ 反例 3：Select-String 检索 Runtime.evaluate（只有 B 组）→ 放行', () => {
  const command = "Select-String -Path plugins\\shot\\*.js -Pattern 'Runtime.evaluate'"
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('④ 反例 4：git status → 放行', () => {
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command: 'git status -sb' } }), 'allow')
})

test('④ 反例 5：不含两组的普通命令（node 跑校验 / shoot-dsh --list）→ 放行', () => {
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command: 'node tools/check-plugins.mjs' } }), 'allow')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command: 'node tools/shoot-dsh.mjs --list' } }), 'allow')
})

test('④ 反例 6：shot_act / shot_live / write 这些工具不在 SHELL_TOOLS，带两组词也放行', () => {
  const command = "node -e \"ev(\\\"document.querySelector('.x').click()\\\")\" // dsh-app://"
  assert.equal(kindsOf({ name: 'shot_act', arguments: { actions: [{ type: 'click', selector: '.x' }] } }), 'allow')
  assert.equal(kindsOf({ name: 'write', arguments: { file_path: 'a.js', content: command } }), 'allow')
})

test('④ 附加：两组常量可单独导出（校准脚本直接喂字符串），理由是模型可见的改道指引', () => {
  assert.ok(R_REAL_RENDERER_A instanceof RegExp)
  assert.ok(R_REAL_RENDERER_B instanceof RegExp)
  const decision = decideCommand('Get-Content cdp-port.txt; node -e "document.querySelector(1).click()"')
  assert.equal(decision.action, 'deny')
  assert.equal(decision.kind, KIND.REAL_RENDERER)
  assert.match(decision.reason, /使用者的真实窗口/)
  assert.match(decision.reason, /shot_live/)
  assert.match(decision.reason, /shot_act/)
})

// --------------------------- 规则④ 收窄（2026-12-02 全库校准出的 11 条误伤：自起 headless）

test('④ 收窄 1：自起 headless 浏览器 + 读它自己的 /json/list + Runtime.evaluate → 放行（不碰使用者窗口）', () => {
  const command = [
    "const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',",
    "  ['--headless=new', '--remote-debugging-port=9336', '--user-data-dir=' + profile, 'about:blank'])",
    "const targets = await (await fetch('http://127.0.0.1:9336/json/list')).json()",
    "await send('Runtime.evaluate', { expression: 'document.body.innerText' })",
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), 'allow')
})

test('④ 收窄 2：自起 headless 但命令里还提到 cdp-port（真在打 DSH 那个渲染器）→ 仍拦', () => {
  const command = [
    "const port = fs.readFileSync('~/.dsh/webview/cdp-port.txt','utf8').trim()",
    "const targets = await (await fetch('http://127.0.0.1:9336/json/list')).json()",
    "await send('Runtime.evaluate', { expression: \"document.querySelector('.x').click()\" })",
    'chrome --headless=new --user-data-dir=/tmp/p',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.REAL_RENDERER)
})

test('④ 收窄 3：dsh-app:// 目标 + 自起浏览器的字样 → 仍拦（提到 dsh-app 就是要动使用者的窗口）', () => {
  const command = [
    "const page = list.find(t => String(t.url).startsWith('dsh-app://'))",
    "await send('Runtime.evaluate', { expression: 'document.querySelector(1).click()' })",
    'chrome --headless=new --remote-debugging-port=9336',
  ].join('\n')
  assert.equal(kindsOf({ name: 'pwsh', arguments: { command } }), KIND.REAL_RENDERER)
})

// ------------------------- 规则⑤（2026-12-02）门路 B：跑脚本前先读文件内容再判

/** 真实 C# 的形态：声明与函数名**不在同一行**（① 的同一行正则在这里等于没上）。 */
const DANGEROUS_CS = [
  '[DllImport("user32.dll")]',
  'public static extern bool SetCursorPos(int x, int y);',
].join('\n')

test('⑤B-1：pwsh -File C:\\x.ps1，脚本里多行 DllImport + SetCursorPos → 拦（win32-script-run）', () => {
  const exec = { name: 'pwsh', arguments: { command: 'pwsh -File C:\\x.ps1' } }
  const decision = decideUi(exec, { readFile: readMap({ 'C:\\x.ps1': DANGEROUS_CS }) })
  assert.equal(decision.action, 'deny')
  assert.equal(decision.kind, KIND.SCRIPT_RUN)
  assert.match(decision.reason, /C:\\x\.ps1/)
  assert.match(decision.reason, /SetCursorPos/)
  assert.match(decision.reason, /shot_live/)
})

test('⑤B-2：& .\\x.ps1 + workdir → 拦（相对路径按 arguments.workdir 解析）', () => {
  const seen = []
  const reader = (file) => {
    seen.push(file)
    return file === 'C:\\work\\x.ps1' ? DANGEROUS_CS : ''
  }
  const exec = { name: 'pwsh', arguments: { command: '& .\\x.ps1', workdir: 'C:\\work' } }
  assert.equal(kindsWith(exec, { readFile: reader }), KIND.SCRIPT_RUN)
  assert.deepEqual(seen, ['C:\\work\\x.ps1'], '必须按 workdir 解析成绝对路径再读')
})

test('⑤B-3：& $p（变量路径）→ 放行，并记一条 unresolved（不猜）', () => {
  const exec = { name: 'pwsh', arguments: { command: '& $p' } }
  const decision = decideUi(exec, { readFile: readMap({}) })
  assert.equal(decision.action, 'allow')
  assert.ok(Array.isArray(decision.notes) && decision.notes.length === 1)
  assert.equal(decision.notes[0].type, 'unresolved')
  assert.match(decision.notes[0].msg, /\$p/)
})

test('⑤B-4：文件不存在（reader 抛 ENOENT）→ 放行 + script-unreadable 的 error note', () => {
  const exec = { name: 'pwsh', arguments: { command: 'pwsh -File C:\\nope.ps1' } }
  const decision = decideUi(exec, { readFile: readMap({}) })
  assert.equal(decision.action, 'allow')
  assert.equal(decision.notes[0].type, 'error')
  assert.equal(decision.notes[0].kind, KIND.SCRIPT_UNREADABLE)
  assert.match(decision.notes[0].msg, /读脚本失败/)
})

test('⑤B-5：bash x.sh，脚本里有 [Win32]::SetCursorPos( → 拦', () => {
  const exec = { name: 'bash', arguments: { command: 'bash C:\\x.sh' } }
  const box = { 'C:\\x.sh': 'powershell -c "[Win32]::SetCursorPos(1,2)"' }
  assert.equal(kindsWith(exec, { readFile: readMap(box) }), KIND.SCRIPT_RUN)
})

test('⑤B-6：Add-Type -Path C:\\x.cs，多行声明 → 拦', () => {
  const exec = { name: 'pwsh', arguments: { command: 'Add-Type -Path C:\\x.cs' } }
  assert.equal(kindsWith(exec, { readFile: readMap({ 'C:\\x.cs': DANGEROUS_CS }) }), KIND.SCRIPT_RUN)
})

test('⑤B-7：干净脚本（Write-Output hi）→ 放行', () => {
  const exec = { name: 'pwsh', arguments: { command: 'pwsh -File C:\\ok.ps1' } }
  assert.equal(kindsWith(exec, { readFile: readMap({ 'C:\\ok.ps1': "Write-Output 'hi'\n" }) }), 'allow')
})

test('⑤B-8：pwsh -Command "Get-Date" 行为不变（回归，一次盘都不读）', () => {
  let reads = 0
  const exec = { name: 'pwsh', arguments: { command: 'pwsh -Command "Get-Date"' } }
  const decision = decideUi(exec, { readFile: () => { reads += 1; throw new Error('不该读盘') } })
  assert.equal(decision.action, 'allow')
  assert.equal(reads, 0)
})

test('⑤B-9：相对路径但没有 workdir → 放行 + unresolved（闸门里没有 cwd，不许猜）', () => {
  const exec = { name: 'pwsh', arguments: { command: '& .\\x.ps1' } }
  const decision = decideUi(exec, { readFile: readMap({ 'C:\\work\\x.ps1': DANGEROUS_CS }) })
  assert.equal(decision.action, 'allow')
  assert.equal(decision.notes[0].type, 'unresolved')
})

test('⑤B-10：Select-String -Path 只是**读**脚本 → 不抽取、不读盘、放行', () => {
  let reads = 0
  const exec = { name: 'pwsh', arguments: { command: "Select-String -Path C:\\x.ps1 -Pattern 'SetCursorPos'" } }
  const decision = decideUi(exec, { readFile: () => { reads += 1; return DANGEROUS_CS } })
  assert.equal(decision.action, 'allow')
  assert.equal(reads, 0, 'Get-Content / Select-String 的 -Path 不是执行')
})

test('⑤B-11：脚本超过 512 KB → 只判前 512 KB（危险内容在截断之后不算命中）', () => {
  const filler = 'x'.repeat(SCRIPT_MAX_CHARS + 10)
  const exec = { name: 'pwsh', arguments: { command: 'pwsh -File C:\\big.ps1' } }
  const decision = decideUi(exec, { readFile: readMap({ 'C:\\big.ps1': filler + DANGEROUS_CS }) })
  assert.equal(decision.action, 'allow')
  assert.ok(decision.notes.some((note) => /512 KB/.test(note.msg)), '截断要留痕')
})

test('⑤B-12：没注入 reader → 放行 + unresolved（decide.js 自己不碰盘）', () => {
  const exec = { name: 'pwsh', arguments: { command: 'pwsh -File C:\\x.ps1' } }
  const decision = decideUi(exec)
  assert.equal(decision.action, 'allow')
  assert.equal(decision.notes[0].type, 'unresolved')
})

test('⑤B-13：脚本内容里连真渲染器 + 驱动它（④ 换个存放处）→ 仍拦，理由是渲染器那份', () => {
  const exec = { name: 'pwsh', arguments: { command: 'pwsh -File C:\\x.ps1' } }
  const content = [
    "const port = fs.readFileSync('cdp-port.txt')",
    "page.click()",
  ].join('\n')
  const decision = decideUi(exec, { readFile: readMap({ 'C:\\x.ps1': content }) })
  assert.equal(decision.action, 'deny')
  assert.equal(decision.kind, KIND.SCRIPT_RUN)
  assert.match(decision.reason, /使用者的真实窗口/)
})

test('⑤B-14：抽取器本身（-File / & / Add-Type / bash；-Path 只认 Add-Type）', () => {
  assert.deepEqual(extractScriptPaths('pwsh -File C:\\a.ps1'), ['C:\\a.ps1'])
  assert.deepEqual(extractScriptPaths('& .\\b.ps1'), ['.\\b.ps1'])
  assert.deepEqual(extractScriptPaths('Add-Type -Path C:\\c.cs'), ['C:\\c.cs'])
  assert.deepEqual(extractScriptPaths('bash d.sh'), ['d.sh'])
  assert.deepEqual(extractScriptPaths('Select-String -Path e.ps1'), [])
  assert.deepEqual(extractScriptPaths('Get-Content -Path f.ps1'), [])
  assert.deepEqual(extractScriptPaths('git status'), [])
})

test('⑤B-15：& "$env:TEMP\\x.ps1"（真实语料最常见形态）→ 固定表展开后读到文件并拦', () => {
  const exec = { name: 'pwsh', arguments: { command: '& "$env:TEMP\\x.ps1"' } }
  const decision = decideUi(exec, { readFile: readMap({ 'C:\\Temp\\x.ps1': DANGEROUS_CS }), env: { TEMP: 'C:\\Temp' } })
  assert.equal(decision.action, 'deny')
  assert.equal(decision.kind, KIND.SCRIPT_RUN)
  assert.equal(decision.path, 'C:\\Temp\\x.ps1')
})

test('⑤B-16：%TEMP% 一样展开；**未知变量**仍然 unresolved（不猜）', () => {
  const ok = decideUi(
    { name: 'pwsh', arguments: { command: 'Add-Type -Path "%TEMP%\\d.cs"' } },
    { readFile: readMap({ 'C:\\Temp\\d.cs': DANGEROUS_CS }), env: { TEMP: 'C:\\Temp' } },
  )
  assert.equal(ok.action, 'deny')
  const unknown = decideUi(
    { name: 'pwsh', arguments: { command: '& "$env:FOO\\x.ps1"' } },
    { readFile: readMap({}), env: { TEMP: 'C:\\Temp' } },
  )
  assert.equal(unknown.action, 'allow')
  assert.equal(unknown.notes[0].type, 'unresolved')
})

test('⑤B-17：不注入 env 就不展开（decide.js 自己不读 process.env）', () => {
  const decision = decideUi(
    { name: 'pwsh', arguments: { command: '& "$env:TEMP\\x.ps1"' } },
    { readFile: readMap({}) },
  )
  assert.equal(decision.action, 'allow')
  assert.equal(decision.notes[0].type, 'unresolved')
})

// ------------------------- 规则⑤ 门路 A：write / edit 落盘脚本（只对脚本扩展名）

test('⑤A-1：write .ps1，内容同行声明 [X]::SetCursorPos( → 拦（win32-script-write）', () => {
  const exec = {
    name: 'write',
    arguments: { file_path: 'C:\\t\\x.ps1', content: 'Add-Type -TypeDefinition "[W]::SetCursorPos(1,2)"' },
  }
  assert.equal(kindsOf(exec), KIND.SCRIPT_WRITE)
})

test('⑤A-2：write .cs，多行 DllImport + 函数名 → 拦（① 的同一行版抓不到它）', () => {
  assert.equal(R_IMPORT.test(DANGEROUS_CS), false, '前提：① 在这份内容上确实不命中')
  assert.equal(R_IMPORT_MULTILINE.test(DANGEROUS_CS), true, '放宽后的多行规则必须命中')
  assert.equal(kindsOf({ name: 'write', arguments: { file_path: 'C:\\t\\x.cs', content: DANGEROUS_CS } }), KIND.SCRIPT_WRITE)
})

test('⑤A-3：**同样的内容写成 .js → 放行**（扩展名闸门，不判非脚本文件）', () => {
  const exec = { name: 'write', arguments: { file_path: 'C:\\t\\x.js', content: DANGEROUS_CS } }
  assert.equal(kindsOf(exec), 'allow')
})

test('⑤A-4：.ps1 里只有 Select-String 检索那个 API 名 → 放行（不是声明/调用位）', () => {
  const content = "Select-String -Path . -Pattern 'SetCursorPos' -List\n"
  assert.equal(kindsOf({ name: 'write', arguments: { file_path: 'C:\\t\\scan.ps1', content } }), 'allow')
})

test('⑤A-5：.md 里写禁令（列举全部被禁 API）→ 放行（文档不是脚本）', () => {
  const content = '禁止 SetForegroundWindow / SetCursorPos / mouse_event / SendInput / keybd_event。\n'
  assert.equal(kindsOf({ name: 'write', arguments: { file_path: 'C:\\t\\RULES.md', content } }), 'allow')
})

test('⑤A-6：edit 的 new_string 含 ::SetCursorPos( → 拦', () => {
  const exec = {
    name: 'edit',
    arguments: { file_path: 'C:\\t\\x.ps1', old_string: 'a', new_string: '[Win32]::SetCursorPos(3,4)' },
  }
  assert.equal(kindsOf(exec), KIND.SCRIPT_WRITE)
})

test('⑤A-7：plugins/ui-guard/** 白名单 → 放行（闸门不许拦自己）', () => {
  assert.equal(isUiGuardPath('plugins/ui-guard/test/fixtures/evil.ps1'), true)
  assert.equal(isUiGuardPath('D:\\repo\\plugins\\ui-guard\\src\\decide.ps1'), true)
  assert.equal(isUiGuardPath('plugins/ui-guard-other/x.ps1'), false)
  const exec = { name: 'write', arguments: { file_path: 'plugins/ui-guard/test/fix.ps1', content: DANGEROUS_CS } }
  assert.equal(kindsOf(exec), 'allow')
})

test('⑤A-8：kernel32/ntdll 的 OpenProcess / NtSuspendProcess 不在名单 → 不拦（误伤回归）', () => {
  const content = [
    '[DllImport("kernel32.dll", SetLastError = true)]',
    'public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
    '[DllImport("ntdll.dll")]',
    'public static extern int NtSuspendProcess(IntPtr handle);',
  ].join('\n')
  assert.equal(kindsOf({ name: 'write', arguments: { file_path: 'C:\\t\\restart-desktop.ps1', content } }), 'allow')
})

test('⑤A-9：扩展名清单是导出的常量，且 Decision 的 kind 互不相同', () => {
  assert.ok(WRITE_EXTS.includes('.ps1') && WRITE_EXTS.includes('.cs'))
  assert.equal(WRITE_EXTS.includes('.js'), false)
  const kinds = Object.values(KIND)
  assert.equal(new Set(kinds).size, kinds.length, 'kind 不许重名')
  assert.ok(decideScript('git status').action === 'allow')
  assert.equal(decideScript(DANGEROUS_CS).kind, KIND.IMPORT)
  assert.equal(resolveScriptPath('C:\\x.ps1', 'C:\\w'), 'C:\\x.ps1')
  assert.equal(resolveScriptPath('x.ps1', 'C:\\w'), 'C:\\w\\x.ps1')
  assert.equal(resolveScriptPath('x.ps1', undefined), null)
})

test('④ 收窄 4：脚本内容里"自起 headless 且不提 DSH 渲染器" → decideScript 也放行（与命令那条同一处收窄）', () => {
  const selfHeaded = [
    '$chrome = Start-Process chrome.exe -ArgumentList "--headless=new","--remote-debugging-port=9336","--user-data-dir=$env:TEMP\\p"',
    '$targets = Invoke-RestMethod http://127.0.0.1:9336/json/list',
    '# 对自起的那个 page 求值',
    '$r = Send-Cdp Runtime.evaluate (Get-Date)',
  ].join('\n')
  assert.equal(decideScript(selfHeaded).action, 'allow', '自起 headless 不该拦')

  const onRealRenderer = [
    '$port = Get-Content "$env:USERPROFILE\\.dsh\\webview\\cdp-port.txt"',
    '$list = Invoke-RestMethod "http://127.0.0.1:$port/json/list"',
    '$r = Send-Cdp Runtime.evaluate "document.querySelector(1).click()"',
  ].join('\n')
  assert.equal(decideScript(onRealRenderer).kind, KIND.REAL_RENDERER, '提到 cdp-port 就仍按 ④ 拦')
})
