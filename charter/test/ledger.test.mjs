/**
 * 记账的测试。硬要求是**"每会话只注入一次，且重启不重复"**，所以这里要证明的是：
 * 记上就算数、换个进程（新的 ledger 实例）仍然算数、环形上限、坏文件不崩、原子写、能清空。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { KEEP, createLedger, ledgerFile, readLedger, writeLedger } from '../src/ledger.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'charter-ledger-'))

test('记一条 → 读得到；**换个进程（新实例）仍然算"记过"**（重启不重复注入）', async () => {
  const home = await makeTmp()
  try {
    const ledger = createLedger({ dshHome: home })
    assert.equal(await ledger.has('session-a'), false, '没记过就是没记过')
    assert.equal(await ledger.mark('session-a', { status: 'injected', violations: 2 }), true)
    assert.equal(await ledger.has('session-a'), true)

    // 模拟宿主重启：内存全丢，只剩盘上的那份
    const reopened = createLedger({ dshHome: home })
    assert.equal(await reopened.has('session-a'), true, '重启之后不该再注入一遍')
    assert.equal(await reopened.has('session-b'), false, '别的会话不受影响')

    const listed = await reopened.list()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].sessionId, 'session-a')
    assert.equal(listed[0].status, 'injected')
    assert.equal(listed[0].violations, 2)
    assert.ok(listed[0].at, '每条都要有时间戳')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('环形上限：超过 KEEP 之后只留最近的，文件不会无限长', async () => {
  const home = await makeTmp()
  try {
    const ledger = createLedger({ dshHome: home })
    for (let index = 0; index < KEEP + 20; index++) {
      await ledger.mark(`session-${String(index).padStart(4, '0')}`, { status: 'injected' })
    }
    const onDisk = await readLedger(home)
    const ids = Object.keys(onDisk.sessions)
    assert.equal(ids.length, KEEP, `最多留 ${KEEP} 条`)
    assert.ok(ids.includes(`session-${String(KEEP + 19).padStart(4, '0')}`), '最新的必须还在')
    assert.ok(!ids.includes('session-0000'), '最老的应该被挤掉')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('坏文件 / 没文件都不崩：读不到就当"没有记录"（看护不能把宿主搞挂）', async () => {
  const home = await makeTmp()
  try {
    assert.deepEqual(await readLedger(home), { version: 1, sessions: {} }, '没有文件 = 空账本')

    await mkdir(path.dirname(ledgerFile(home)), { recursive: true })
    await writeFile(ledgerFile(home), '{ 这不是 JSON', 'utf8')
    assert.deepEqual(await readLedger(home), { version: 1, sessions: {} }, '坏文件 = 空账本，不抛')

    await writeFile(ledgerFile(home), JSON.stringify({ sessions: { good: { at: 'x' }, bad: 'nope', '': { at: 'y' } } }), 'utf8')
    const parsed = await readLedger(home)
    assert.deepEqual(Object.keys(parsed.sessions), ['good'], '非对象条目与空 id 被丢掉，好的留下')

    // 坏账本时 has() 仍然是 false 而不是抛异常
    const ledger = createLedger({ dshHome: home })
    assert.equal(await ledger.has('whatever'), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('原子写：写 .tmp 再 rename，不留半截文件', async () => {
  const home = await makeTmp()
  try {
    await writeLedger(home, { 'session-a': { at: '2026-10-19T00:00:00.000Z', status: 'injected' } })
    const text = await readFile(ledgerFile(home), 'utf8')
    assert.match(text, /"version": 1/)
    assert.match(text, /session-a/)
    assert.ok(!text.startsWith('\uFEFF'), '不许有 BOM（JSON 会直接非法）')
    const files = await readdir(path.dirname(ledgerFile(home)))
    assert.deepEqual(files.filter((name) => name.endsWith('.tmp')), [], '目录里不该留下 .tmp')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('写不进去时 mark 返回 false（调用方只记一条 warn，不改变行为）', async () => {
  // 把 <DSH_HOME> 指向一个"父级是文件"的路径，mkdir 必然失败
  const home = await makeTmp()
  try {
    const blocker = path.join(home, 'blocked')
    await writeFile(blocker, 'not a directory\n', 'utf8')
    const ledger = createLedger({ dshHome: path.join(blocker, 'sub') })
    assert.equal(await ledger.mark('session-a', { status: 'injected' }), false, '写盘失败要如实返回 false')
    // 失败之后仍然可用（写链没被污染）
    assert.equal(await ledger.has('session-a'), true, '内存里还是记下了，同一进程内不会重复注入')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('清空：内存与磁盘一起清', async () => {
  const home = await makeTmp()
  try {
    const ledger = createLedger({ dshHome: home })
    await ledger.mark('session-a', { status: 'injected' })
    assert.equal(await ledger.clear(), true)
    assert.equal(await ledger.has('session-a'), false)
    assert.deepEqual((await readLedger(home)).sessions, {}, '磁盘也清了')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
