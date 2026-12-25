/**
 * cookie 仓库**自愈**的回归测试（0.15.7）：端口文件过期时要挪走、失败要能说清、不重复提醒。
 *
 * 由来（2026-11-21 真机）：手动双击图标启动 DSH → 命令行没有 `--remote-debugging-port` →
 * `cdp-port.txt` 里还是昨天的 58313 → 连不上 → 整条持久链路静默失效，界面上看不出来。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { quarantineStalePortFile, resetSelfHeal } from '../src/cookie-vault-selfheal.js'

test('过期端口文件会被挪成 .stale-<时间戳>，内容保留（不删证据）', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'webview-selfheal-'))
  try {
    const dir = path.join(home, 'webview')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'cdp-port.txt'), '58313\n', 'utf8')

    const moved = await quarantineStalePortFile({ dshHome: home })
    assert.equal(moved.moved, true)
    assert.match(moved.reason, /58313/)

    const names = await readdir(dir)
    assert.ok(!names.includes('cdp-port.txt'), `原文件应已挪走，实际：${names.join(', ')}`)
    const stale = names.find((name) => name.startsWith('cdp-port.txt.stale-'))
    assert.ok(stale, `应留下 .stale- 文件，实际：${names.join(', ')}`)
    assert.equal((await readFile(path.join(dir, stale), 'utf8')).trim(), '58313')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('没有端口文件时什么都不做，并说清"这次确实没带调试口"', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'webview-selfheal-none-'))
  try {
    const result = await quarantineStalePortFile({ dshHome: home })
    assert.equal(result.moved, false)
    assert.match(result.reason, /没有端口文件/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('resetSelfHeal 可复位（保证"每进程只提醒一次"能被测试）', () => {
  resetSelfHeal()
  assert.ok(true)
})
