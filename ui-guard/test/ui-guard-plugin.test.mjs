/**
 * 装配层测试：`apply()` 真的挂上 `tools.guard()` 之后，行为是否符合契约。
 *
 * 这里用一个**假的 tools 服务**（`guard` + `register`），完全不需要宿主：
 *   - 该拦的调用 → 回调返回字符串（宿主据此拒绝）；
 *   - 该放的调用 → 回调返回 undefined；
 *   - `decideUi` 抛异常 → 也返回 undefined（内部错误一律放行），并落一条 error 日志；
 *   - 日志有界：超过 500 行只留最新 500 行；
 *   - `ui_guard_status` 报"是否挂上 / 拒绝几次 / 最近 5 条"。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'

/** 假宿主：收集 guard 回调与注册的工具。 */
function fakeTools() {
  const state = { guardFn: null, tools: [] }
  return {
    state,
    service: {
      guard(fn) { state.guardFn = fn },
      register(tool) { state.tools.push(tool) },
    },
  }
}

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'ui-guard-'))
}

test('apply：挂上 guard，拦 Win32 调用并返回字符串理由', async () => {
  const dir = tempDir()
  try {
    const { state, service } = fakeTools()
    const ctx = { tools: service }
    await apply(ctx, { logFile: path.join(dir, 'guard.log') })

    assert.equal(typeof state.guardFn, 'function', 'guard 应被挂上')

    const denied = state.guardFn({ name: 'pwsh', arguments: { command: '[User32]::SetCursorPos(1,2)' } })
    assert.equal(typeof denied, 'string', '拒绝时返回字符串（宿主据此拒绝）')
    assert.match(denied, /不许用 Win32 抢前台焦点/)

    const allowed = state.guardFn({ name: 'pwsh', arguments: { command: 'git status -sb' } })
    assert.equal(allowed, undefined, '放行时返回 undefined')

    const nonShell = state.guardFn({ name: 'write', arguments: { file_path: 'a.js', content: '[X]::SetCursorPos(1,2)' } })
    assert.equal(nonShell, undefined, '非 shell 工具放行')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply：内部异常一律放行（绝不搞崩工具调用），并记 error 日志', async () => {
  const dir = tempDir()
  try {
    const { state, service } = fakeTools()
    // 传一个 arguments 的 getter 会抛的对象，模拟判定过程内部出错。
    await apply({ tools: service }, { logFile: path.join(dir, 'guard.log') })
    const explosive = {
      name: 'pwsh',
      get arguments() { throw new Error('boom') },
    }
    assert.equal(state.guardFn(explosive), undefined, '内部异常必须放行')

    const log = readFileSync(path.join(dir, 'guard.log'), 'utf8')
    assert.match(log, /内部错误（本次放行）：boom/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply：宿主没有 tools.guard() 时只 warn 不抛', async () => {
  const dir = tempDir()
  try {
    const warnings = []
    const ctx = { tools: { register() {} }, logger: { warn: (msg) => warnings.push(msg) } }
    await apply(ctx, { logFile: path.join(dir, 'guard.log') })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /没有提供 tools\.guard/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply：拒绝记录有界（最多 500 行），状态工具报最新 5 条', async () => {
  const dir = tempDir()
  try {
    const logFile = path.join(dir, 'guard.log')
    // 预置 600 行历史记录，模拟长期运行。
    mkdirSync(dir, { recursive: true })
    const lines = []
    for (let i = 0; i < 600; i += 1) {
      lines.push(JSON.stringify({ at: new Date(2026, 0, 1).toISOString(), type: 'deny', tool: 'pwsh', kind: 'win32-call', cmd: `old-${i}` }))
    }
    writeFileSync(logFile, `${lines.join('\n')}\n`, 'utf8')

    const { state, service } = fakeTools()
    await apply({ tools: service }, { logFile })

    // 再产生 3 条新拒绝。
    for (let i = 0; i < 3; i += 1) {
      state.guardFn({ name: 'pwsh', arguments: { command: `[User32]::SetCursorPos(${i},0)` } })
    }

    const text = readFileSync(logFile, 'utf8')
    const kept = text.split('\n').filter((line) => line.trim() !== '')
    assert.ok(kept.length <= 500, `日志最多 500 行，实际 ${kept.length}`)
    // 最新的一定在：末尾 3 条新拒绝。
    const parsed = kept.map((line) => JSON.parse(line))
    const deniesWithNew = parsed.filter((entry) => entry.type === 'deny' && String(entry.cmd).includes('SetCursorPos(2,0)'))
    assert.equal(deniesWithNew.length, 1, '最新的拒绝记录必须还在')

    const status = state.tools.find((tool) => tool.name === 'ui_guard_status')
    assert.ok(status, '必须注册 ui_guard_status')
    const value = await status.execute()
    assert.equal(value.mounted, true)
    assert.ok(value.denied >= 3)
    assert.equal(value.recent.length, 5, '最近记录最多 5 条')
    assert.equal(value.recent[0].cmd.includes('SetCursorPos(2,0)'), true, '最新一条排在最前')
    for (const item of value.recent) {
      assert.ok(['pwsh', 'bash'].includes(item.tool))
      assert.ok(typeof item.kind === 'string' && item.kind.length > 0)
      assert.ok(typeof item.at === 'string' && item.at.length > 0)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --------------------------------------- 规则⑤（2026-12-02）装配层的两条约定

test('apply⑤-A：写脚本被拒时，日志的 cmd 取 file_path（不是空串）', async () => {
  const dir = tempDir()
  try {
    const logFile = path.join(dir, 'guard.log')
    const { state, service } = fakeTools()
    await apply({ tools: service }, { logFile })

    const denied = state.guardFn({
      name: 'write',
      arguments: {
        file_path: 'C:\\tmp\\evil.ps1',
        content: ['[DllImport("user32.dll")]', 'public static extern bool SetCursorPos(int x, int y);'].join('\n'),
      },
    })
    assert.equal(typeof denied, 'string', '写危险脚本必须被拒')
    assert.match(denied, /SetCursorPos/)
    assert.match(denied, /C:\\\\tmp\\\\evil\.ps1|C:\\tmp\\evil\.ps1/, '理由里要写出是哪个文件')

    const parsed = readFileSync(logFile, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
    const deny = parsed.find((entry) => entry.type === 'deny')
    assert.ok(deny, '必须落一条 deny 记录')
    assert.equal(deny.tool, 'write')
    assert.equal(deny.kind, 'win32-script-write')
    assert.equal(deny.cmd, 'C:\\tmp\\evil.ps1', 'cmd 字段必须按工具取 file_path')
    assert.equal(deny.path, 'C:\\tmp\\evil.ps1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply⑤-B：脚本读不出来（文件不存在）→ 放行 + 一条 script-unreadable 的 error 日志', async () => {
  const dir = tempDir()
  try {
    const logFile = path.join(dir, 'guard.log')
    const { state, service } = fakeTools()
    await apply({ tools: service }, { logFile })

    const missing = path.join(dir, '不存在的脚本-9f3c.ps1')
    const decision = state.guardFn({ name: 'pwsh', arguments: { command: `pwsh -File "${missing}"` } })
    assert.equal(decision, undefined, '读不出来必须放行')

    const parsed = readFileSync(logFile, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
    const entry = parsed.find((item) => item.kind === 'script-unreadable')
    assert.ok(entry, '必须落一条 script-unreadable')
    assert.equal(entry.type, 'error')
    assert.match(entry.msg, /读脚本失败/)
    assert.equal(entry.path, missing)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply⑤-B：真读到危险脚本 → 拒；超过 512 KB 的文件只读前 512 KB（有界读）', async () => {
  const dir = tempDir()
  try {
    const logFile = path.join(dir, 'guard.log')
    const dangerous = path.join(dir, 'danger.ps1')
    writeFileSync(dangerous, ['[DllImport("user32.dll")]', 'public static extern bool SetCursorPos(int x, int y);'].join('\n'), 'utf8')
    // 危险内容在 512 KB 之后：必须读完上限就停，判不到 → 放行且记一条 info。
    const big = path.join(dir, 'big.ps1')
    writeFileSync(big, `${'x'.repeat(600 * 1024)}\n[Win32]::SetCursorPos(1, 2)\n`, 'utf8')

    const { state, service } = fakeTools()
    await apply({ tools: service }, { logFile })

    const denied = state.guardFn({ name: 'pwsh', arguments: { command: `pwsh -File "${dangerous}"` } })
    assert.equal(typeof denied, 'string', '要跑危险脚本必须拒')
    assert.match(denied, /win32\.dll|SetCursorPos/)

    const allowed = state.guardFn({ name: 'pwsh', arguments: { command: `pwsh -File "${big}"` } })
    assert.equal(allowed, undefined, '超过上限的尾部不判')
    const parsed = readFileSync(logFile, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
    assert.ok(parsed.some((item) => /512 KB/.test(String(item.msg ?? ''))), '截断要留一条 info')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ------------------------- 拒绝记录的身份与预览（2026-12-02：cmd 只留 80 字，payload 全丢）

/** 读日志里第一条 deny 记录。 */
function firstDeny(logFile) {
  const parsed = readFileSync(logFile, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
  return parsed.find((entry) => entry.type === 'deny')
}

test('deny 记录：callId / sessionId / 双端预览 / 原长 / 短哈希', async () => {
  const dir = tempDir()
  try {
    const logFile = path.join(dir, 'guard.log')
    const { state, service } = fakeTools()
    await apply({ tools: service }, { logFile })

    // 复刻真机形状：前面一大段与本插件无关的内容，会命中的调用在**后半段**（前 300 字之外）。
    const call = '[User32]::SetCursorPos(1,2)'
    const command = `cd D:\\DeepSeekHarness-plug-in\\deep-seek-harness-plug-in\\plugins\\ui-guard; node -e "${'x'.repeat(260)}"; ${call}`
    const denied = state.guardFn({
      name: 'pwsh',
      callId: 'call-7f3a91',
      agent: { id: 'session-109b8d08-35bc-4662-8c20-97aadf121912' },
      arguments: { command },
    })
    assert.equal(typeof denied, 'string', '这条命令必须被拒')

    const deny = firstDeny(logFile)
    assert.ok(deny, '必须落一条 deny 记录')
    assert.equal(deny.callId, 'call-7f3a91', 'callId 来自 exec.callId')
    assert.equal(deny.sessionId, 'session-109b8d08-35bc-4662-8c20-97aadf121912', 'sessionId 来自 exec.agent.id')
    assert.equal(deny.cmdLength, command.length, 'cmdLength 是原长（不是截断后的长度）')
    assert.equal(deny.cmdSha1, createHash('sha1').update(command, 'utf8').digest('hex').slice(0, 12), 'cmdSha1 是整条的 sha1 前 12 位')
    assert.equal(deny.cmdSha1.length, 12)
    assert.ok(typeof deny.cmdHead === 'string' && deny.cmdHead.length <= 300, `cmdHead 长度必须 ≤300，实际 ${deny.cmdHead.length}`)
    assert.equal(deny.cmdHead, command.slice(0, 300))
    assert.equal(deny.cmd, deny.cmdHead, 'cmd 保留 = cmdHead（向后兼容）')
    assert.equal(deny.cmdTail, command.slice(-120), 'cmdTail 是后 120 字')
    assert.ok(deny.cmdTail.includes(call), '前 300 字之外的命中关键词必须留在 cmdTail 里')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deny 记录：没有 arguments.command 时（write/edit）用 file_path 做同样的预览与 sha1', async () => {
  const dir = tempDir()
  try {
    const logFile = path.join(dir, 'guard.log')
    const { state, service } = fakeTools()
    await apply({ tools: service }, { logFile })

    const filePath = `C:\\tmp\\${'a'.repeat(20)}\\evil-5d2e.ps1`
    const denied = state.guardFn({
      name: 'write',
      callId: 'call-31c0',
      agent: { id: 'session-child-01' },
      arguments: {
        file_path: filePath,
        content: ['[DllImport("user32.dll")]', 'public static extern bool SetCursorPos(int x, int y);'].join('\n'),
      },
    })
    assert.equal(typeof denied, 'string', '写危险脚本必须被拒')

    const deny = firstDeny(logFile)
    assert.equal(deny.tool, 'write')
    assert.equal(deny.callId, 'call-31c0')
    assert.equal(deny.sessionId, 'session-child-01')
    assert.equal(deny.path, filePath)
    assert.equal(deny.cmdHead, filePath, '没有 command 时取 file_path')
    assert.equal(deny.cmd, filePath)
    assert.equal(deny.cmdLength, filePath.length)
    assert.equal(deny.cmdSha1, createHash('sha1').update(filePath, 'utf8').digest('hex').slice(0, 12))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
