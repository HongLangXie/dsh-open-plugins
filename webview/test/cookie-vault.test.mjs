/**
 * cookie 仓库的**纯逻辑**回归测试（真测试，不联网、不碰真实 `~/.dsh`、不起定时器）。
 *
 * 覆盖三处曾经真机踩过的地方：
 *   1. `domainMatches`：`.example.com` 要覆盖子域、但不能覆盖 `notexample.com`。
 *   2. `verdictFor`：四种情形各自给不同的、带修法的话——尤其是"这次启动没带调试口"
 *      这一条（2026-11-21 手动双击图标启动 → 全链路静默失效，界面上看不出来）。
 *   3. `readCookieVault` 对坏 JSON 的处置：留 `.bak` 并当空返回，**不抛**。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { domainMatches, cookieVaultFile, readCookieVault } from '../src/cookie-vault.js'
import { verdictFor } from '../src/cookie-vault-tool.js'

test('domainMatches：点前缀域名只覆盖自己与子域', () => {
  assert.equal(domainMatches('.example.com', 'example.com'), true)
  assert.equal(domainMatches('.example.com', 'a.example.com'), true)
  assert.equal(domainMatches('.example.com', 'a.b.example.com'), true)
  assert.equal(domainMatches('.example.com', 'notexample.com'), false)
  assert.equal(domainMatches('example.com', 'example.com'), true)
  assert.equal(domainMatches('', 'example.com'), false)
  assert.equal(domainMatches('.example.com', ''), false)
})

test('verdictFor：没带调试口时给出可执行的修法', () => {
  const line = verdictFor({ running: true, enabled: true, port: null, reason: '端口 58313 连不上' })
  assert.match(line, /没带调试口/)
  assert.match(line, /带调试口|--remote-debugging-port/)
})

test('verdictFor：还没跑过 / 被关掉 / 正常 三种各自不同', () => {
  const notStarted = verdictFor({ running: false, enabled: false, port: null, reason: '还没跑过' })
  assert.match(notStarted, /还没开始跑/)

  const disabled = verdictFor({ running: false, enabled: false, port: null, reason: 'cookie 仓库已关（cookieVault === false）' })
  assert.match(disabled, /cookieVault=false/)

  const ok = verdictFor({
    running: true, enabled: true, port: 54791, portSource: '端口文件',
    lastRestoreAt: '2026-11-20T03:22:19Z', counts: { cookies: 6, httpOnly: 1 }, reason: '已导出 6 条',
  })
  assert.match(ok, /54791/)
  assert.match(ok, /httpOnly 1/)
  assert.match(ok, /2026-11-20/)
})

test('readCookieVault：坏 JSON 留 .bak 并当空返回，不抛', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'webview-vault-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const file = cookieVaultFile(home)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, '{ 这不是合法 JSON', 'utf8')

    const read = await readCookieVault({ dshHome: home })
    assert.equal(read.targets.length, 0)
    assert.match(read.reason, /不是合法 JSON/)

    const names = await readdir(path.dirname(file))
    assert.ok(names.some((name) => name.endsWith('.bak')), `期望留了 .bak，实际：${names.join(', ')}`)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test('readCookieVault：文件不存在时返回空且没有任何 reason（正常情况）', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'webview-vault-empty-'))
  try {
    const read = await readCookieVault({ dshHome: home })
    assert.equal(read.targets.length, 0)
    assert.equal(read.reason, '')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
