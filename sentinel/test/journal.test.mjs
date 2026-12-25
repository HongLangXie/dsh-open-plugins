/**
 * 记账的测试。**"活过一次重启"是硬要求**，所以这里要证明的是：
 * 去重、环形上限、原子落盘、坏文件不崩、以及"上次没跑完"读得回来。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { KEEP, createJournal, incidentKey, journalFile, readJournal, unfinishedFrom, writeJournal } from '../src/journal.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'sentinel-journal-'))

const makeIncident = (over = {}) => ({
  kind: 'turn-open-while-idle',
  severity: 'high',
  sessionId: 'session-a',
  turn: 1,
  detail: '状态回到 idle，但回合 1 没有 turn/end',
  ...over,
})

test('记一条 → 能读回来；同一事故**只记一次**', async () => {
  const home = await makeTmp()
  try {
    const journal = createJournal({ dshHome: home })
    assert.equal(await journal.record(makeIncident()), true, '第一条要记下')
    assert.equal(await journal.record(makeIncident()), false, '同一会话+同一轮+同一类：不重复记')
    assert.equal(await journal.record(makeIncident({ turn: 2 })), true, '换一轮就是新事故')

    const listed = await journal.list()
    assert.equal(listed.length, 2)
    assert.equal(listed[0].turn, 2, '新的在前')
    assert.ok(listed[0].at, '每条都要有时间戳')

    // 换个记账器（模拟重启）也能读到，且不会把旧的当新的重记
    const reopened = createJournal({ dshHome: home })
    assert.equal((await reopened.list()).length, 2, '重启之后账本还在')
    assert.equal(await reopened.record(makeIncident()), false, '旧事故仍然算"记过"')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('环形上限：超过 KEEP 之后只留最近的，文件不会无限长', async () => {
  const home = await makeTmp()
  try {
    const journal = createJournal({ dshHome: home })
    for (let turn = 1; turn <= KEEP + 20; turn++) {
      await journal.record(makeIncident({ turn }))
    }
    const listed = await journal.list({ limit: 1000 })
    assert.equal(listed.length, KEEP, `最多留 ${KEEP} 条`)
    assert.equal(listed[0].turn, KEEP + 20, '留下的必须是最新的')
    const onDisk = await readJournal(home)
    assert.equal(onDisk.incidents.length, KEEP, '磁盘上也一样')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('坏文件/没文件都不崩：读不到就当没有（看护不能把宿主搞挂）', async () => {
  const home = await makeTmp()
  try {
    assert.deepEqual(await readJournal(home), { version: 1, incidents: [] }, '没有文件 = 空账本')

    await mkdir(path.dirname(journalFile(home)), { recursive: true })
    await writeFile(journalFile(home), '{ 这不是 JSON', 'utf8')
    assert.deepEqual(await readJournal(home), { version: 1, incidents: [] }, '坏文件 = 空账本，不抛')

    await writeFile(journalFile(home), JSON.stringify({ incidents: [null, 'x', makeIncident()] }), 'utf8')
    const parsed = await readJournal(home)
    assert.equal(parsed.incidents.length, 1, '非对象条目被丢掉，好的留下')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('原子写：写的是 .tmp 再 rename（不留半截文件）', async () => {
  const home = await makeTmp()
  try {
    await writeJournal(home, { incidents: [makeIncident()] })
    const text = await readFile(journalFile(home), 'utf8')
    assert.match(text, /"version": 1/)
    assert.match(text, /turn-open-while-idle/)
    // 目录里不该留下 .tmp
    const { readdir } = await import('node:fs/promises')
    const files = await readdir(path.dirname(journalFile(home)))
    assert.deepEqual(files.filter((name) => name.endsWith('.tmp')), [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('清空：内存与磁盘一起清', async () => {
  const home = await makeTmp()
  try {
    const journal = createJournal({ dshHome: home })
    await journal.record(makeIncident())
    await journal.clear()
    assert.deepEqual(await journal.list(), [])
    assert.deepEqual((await readJournal(home)).incidents, [], '磁盘也清了')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('unfinishedFrom：只挑"真的没跑完"（高严重度）', () => {
  const incidents = [
    makeIncident({ severity: 'high', kind: 'turn-open-while-idle' }),
    makeIncident({ severity: 'medium', kind: 'stalled-running', turn: 2 }),
    makeIncident({ severity: 'high', kind: 'agent-error', turn: 3 }),
  ]
  const unfinished = unfinishedFrom(incidents)
  assert.equal(unfinished.length, 2)
  assert.ok(unfinished.every((incident) => incident.severity === 'high'))
  assert.deepEqual(unfinishedFrom(undefined), [], '没有账本也不崩')
})

test('incidentKey：会话/轮次/类型任一不同就是不同的事故', () => {
  assert.equal(incidentKey(makeIncident()), incidentKey(makeIncident()))
  assert.notEqual(incidentKey(makeIncident()), incidentKey(makeIncident({ turn: 2 })))
  assert.notEqual(incidentKey(makeIncident()), incidentKey(makeIncident({ sessionId: 'b' })))
  assert.notEqual(incidentKey(makeIncident()), incidentKey(makeIncident({ kind: 'agent-error' })))
})
