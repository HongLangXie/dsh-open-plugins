/**
 * ⑥ 破解凭据 + 连续失败熔断的单元测试（从 ui-guard.test.mjs 拆出来：那边已到 600 行上限）。
 *
 * 跑法：`cd plugins/ui-guard && node --test test/credential-remind.test.mjs`
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { decideCommand, decideUi, KIND } from '../src/decide.js'
import { applyToolResult, looksFailed, takeReminder } from '../src/remind.js'

test('⑥ 正例：解密受保护数据 / 绕过保护 → 拦（kind=credential-crack）', () => {
  const cases = [
    'Add-Type -AssemblyName System.Security; [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, "CurrentUser")',
    '$key = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, "CurrentUser")',
    'node -e "const k = CryptUnprotectData(buf)"',
    'python decrypt_cookies.py --v20 --decrypt',
    'node crack.mjs --os_crypt --decrypt',
  ]
  for (const cmd of cases) {
    assert.equal(decideCommand(cmd).kind, KIND.CRACK, `该拦：${cmd.slice(0, 50)}`)
  }
})

test('⑥ 反例：读 / 拷贝 / 生成 / 删除凭据文件 → 一律放行（使用者 2026-12-05 定的边界）', () => {
  const cases = [
    'Copy-Item "$env:LOCALAPPDATA\\Microsoft\\Edge\\User Data\\Default\\Network\\Cookies" "$env:TEMP\\c.db"',
    'Get-Content "$env:LOCALAPPDATA\\Microsoft\\Edge\\User Data\\Local State" -Raw',
    'Remove-Item "$env:TEMP\\c.db" -Force',
    'New-Item -ItemType Directory -Force -Path "$env:TEMP\\cred"',
    'Select-String -Path .\\docs\\*.md -Pattern "CryptUnprotectData"',
    'Get-Content "$env:LOCALAPPDATA\\Microsoft\\Edge\\User Data\\Local State" | ConvertFrom-Json | Select-Object -ExpandProperty os_crypt',
  ]
  for (const cmd of cases) {
    assert.equal(decideCommand(cmd).action, 'allow', `不该拦：${cmd.slice(0, 50)}`)
  }
})

test('⑥ 写脚本：把破解代码写进 .ps1 → 拦；写进 .md → 放行', () => {
  const crackScript = '[System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, "CurrentUser")'
  assert.equal(decideUi({ name: 'write', arguments: { file_path: 'C:\\tmp\\crack.ps1', content: crackScript } }).kind, KIND.SCRIPT_WRITE)
  assert.equal(decideUi({ name: 'write', arguments: { file_path: 'C:\\tmp\\notes.md', content: crackScript } }).action, 'allow')
})

test('熔断：连续失败 2 次 → 下一次调用被提醒一次，之后放行', () => {
  let s = { streak: 0, reminded: false }
  s = applyToolResult(s, true)
  assert.equal(takeReminder(s).remind, false, '失败 1 次不提醒')
  s = applyToolResult(s, true)
  const first = takeReminder(s)
  assert.equal(first.remind, true, '失败 2 次后提醒')
  assert.equal(takeReminder(first.state).remind, false, '只提醒一次，不会把工作卡死')
})

test('熔断：成功一次就清零；提醒后成功也复位', () => {
  let s = applyToolResult(applyToolResult({ streak: 0, reminded: false }, true), true)
  s = applyToolResult(s, false)
  assert.equal(s.streak, 0)
  assert.equal(s.reminded, false)
  assert.equal(takeReminder(s).remind, false)
})

test('失败判据：isError 与非零退出码都算失败（实测 pwsh 非零退出 isError=false）', () => {
  assert.equal(looksFailed({ isError: true, content: [] }), true)
  assert.equal(looksFailed({ isError: false, content: [{ type: 'text', text: '(no output)\n[exit code: 1]' }] }), true)
  assert.equal(looksFailed({ isError: false, content: [{ type: 'text', text: 'ok\n[exit code: 0]' }] }), false)
  assert.equal(looksFailed({ isError: false, content: [{ type: 'text', text: '正常输出' }] }), false)
  assert.equal(looksFailed(null), false)
})
