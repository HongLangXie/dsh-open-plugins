/**
 * 台账的测试。
 *
 * "重启后还能查"是硬要求，所以这里要证明的是：只在变化时追加、字段齐全（没有 undefined）、
 * 环形上限、坏行不崩、以及并发/重复调用幂等。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MAX_ENTRIES, ledgerDirOf, ledgerFileOf, readLedger, recordChanges } from '../src/ledger.js'

const makeHome = () => mkdtemp(path.join(tmpdir(), 'subagent-status-ledger-'))

/** 一条观测（字段与 tools.js 里给的那份一致）。 */
const observation = (over = {}) => ({
  sessionId: 'parent-1',
  childId: 'child-1',
  label: '干活',
  mode: 'continuable',
  state: 'finished',
  why: '没有活 agent，目录还在',
  ...over,
})

/** 台账一行应有的字段（顺序无关，但**一个都不许少**）。 */
const FIELDS = ['at', 'sessionId', 'childId', 'label', 'mode', 'state', 'prevState', 'why']

/** 把台账文件读成解析后的行。 */
async function readLines(home) {
  const text = await readFile(ledgerFileOf(home), 'utf8')
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
}

/** 直接往台账里塞若干行（用来造"很长的历史"）。 */
async function writeLedger(home, entries) {
  await mkdir(ledgerDirOf(home), { recursive: true })
  const body = entries.map((entry) => JSON.stringify(entry)).join('\n')
  await writeFile(ledgerFileOf(home), `${body}\n`, 'utf8')
}

const oldEntry = (index) => ({
  at: '2026-10-01T00:00:00.000Z',
  sessionId: 'old-session',
  childId: `old-${index}`,
  label: '旧的',
  mode: 'continuable',
  state: 'finished',
  prevState: null,
  why: '首次记录：已完成',
})

test('路径：<DSH_HOME>/subagent-status/ledger.jsonl', () => {
  const home = path.join(path.sep, 'fake-home')
  assert.equal(ledgerFileOf(home), path.join(home, 'subagent-status', 'ledger.jsonl'))
  assert.equal(ledgerDirOf(home), path.join(home, 'subagent-status'))
  assert.equal(MAX_ENTRIES, 500)
})

test('首次记录：每条都追加，prevState 是 null，字段齐全且没有 undefined', async () => {
  const home = await makeHome()
  try {
    const result = await recordChanges(home, {
      at: '2026-10-21T14:30:00.000Z',
      observations: [
        observation({ childId: 'child-1', state: 'finished' }),
        observation({ childId: 'child-2', state: 'lost', why: '没有活 agent，目录也没了' }),
      ],
    })
    assert.equal(result.added.length, 2)
    assert.equal(result.unchanged, 0)
    assert.equal(result.total, 2)

    const lines = await readLines(home)
    assert.equal(lines.length, 2)
    for (const line of lines) {
      assert.deepEqual(Object.keys(line).sort(), [...FIELDS].sort(), '字段必须齐全')
      assert.equal(line.at, '2026-10-21T14:30:00.000Z')
      assert.equal(line.prevState, null, '首次记录没有上一次状态')
      assert.equal(line.sessionId, 'parent-1')
      // 无损 JSON：往返之后完全相等（有任何 undefined/Date/NaN 这里会失败）
      assert.deepEqual(JSON.parse(JSON.stringify(line)), line)
      assert.equal(line.why.length > 0, true)
    }
    assert.equal(lines[1].why, '没有活 agent，目录也没了', '观测给了 why 就用它')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('状态没变就不重复记（幂等）：再调一次什么都不加', async () => {
  const home = await makeHome()
  try {
    const observations = [observation({ childId: 'child-1' }), observation({ childId: 'child-2', state: 'lost' })]
    await recordChanges(home, { observations })
    const again = await recordChanges(home, { observations })
    assert.deepEqual(again.added, [])
    assert.equal(again.unchanged, 2)
    assert.equal(again.total, 2)
    assert.equal((await readLines(home)).length, 2, '文件没有变长')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('状态变化就追加，prevState 是上一次的状态', async () => {
  const home = await makeHome()
  try {
    await recordChanges(home, { observations: [observation({ childId: 'child-1', state: 'finished', why: '' })] })
    const changed = await recordChanges(home, {
      observations: [observation({ childId: 'child-1', state: 'lost', why: '没有活 agent，目录也没了' })],
    })
    assert.equal(changed.added.length, 1)
    assert.equal(changed.unchanged, 0)
    assert.equal(changed.total, 2)
    assert.equal(changed.added[0].state, 'lost')
    assert.equal(changed.added[0].prevState, 'finished')
    assert.equal(changed.added[0].why, '没有活 agent，目录也没了')

    // 没给 why 时自动生成"从哪来、到哪去"
    const again = await recordChanges(home, { observations: [observation({ childId: 'child-1', state: 'running', why: '' })] })
    assert.equal(again.added[0].prevState, 'lost')
    assert.equal(again.added[0].why, '失联 → 运行中')

    const lines = await readLines(home)
    assert.deepEqual(lines.map((line) => line.state), ['finished', 'lost', 'running'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('超过 MAX_ENTRIES：只留最近的 N 条，最旧的被挤掉', async () => {
  const home = await makeHome()
  try {
    await writeLedger(home, Array.from({ length: MAX_ENTRIES - 1 }, (_, index) => oldEntry(index)))
    assert.equal((await readLedger(home)).total, MAX_ENTRIES - 1)

    const result = await recordChanges(home, {
      observations: [
        observation({ childId: 'new-1', state: 'finished' }),
        observation({ childId: 'new-2', state: 'lost' }),
      ],
    })
    assert.equal(result.added.length, 2)
    assert.equal(result.total, MAX_ENTRIES)

    const lines = await readLines(home)
    assert.equal(lines.length, MAX_ENTRIES)
    assert.equal(lines[0].childId, 'old-1', '最旧的那条被挤掉')
    assert.equal(lines[lines.length - 1].childId, 'new-2', '最新的在最后')
    assert.equal((await readLedger(home)).total, MAX_ENTRIES)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('坏行跳过：不是 JSON / 不是对象都不抛，好的留下', async () => {
  const home = await makeHome()
  try {
    await mkdir(ledgerDirOf(home), { recursive: true })
    await writeFile(
      ledgerFileOf(home),
      [
        JSON.stringify(oldEntry(0)),
        '{ 这不是 JSON',
        '',
        '[]',
        JSON.stringify(oldEntry(1)),
        '   ',
      ].join('\n'),
      'utf8',
    )
    const ledger = await readLedger(home)
    assert.equal(ledger.entries.length, 2, '两条好的留下')
    assert.equal(ledger.total, 2)
    assert.equal(ledger.badLines, 2, '坏行计数：坏 JSON 一条、数组一条')
    assert.equal(ledger.file, ledgerFileOf(home))

    // 还能继续追加（坏行不影响写入）
    const result = await recordChanges(home, { observations: [observation({ childId: 'child-9' })] })
    assert.equal(result.added.length, 1)
    assert.equal(result.total, 3)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('没有台账文件：读是空账本、写会建目录（都不抛）', async () => {
  const home = await makeHome()
  try {
    assert.deepEqual(await readLedger(home), { entries: [], total: 0, badLines: 0, file: ledgerFileOf(home) })
    const empty = await recordChanges(home, { observations: [] })
    assert.deepEqual(empty, { added: [], unchanged: 0, total: 0 })
    await assert.rejects(stat(ledgerFileOf(home)), '没有观测就不该建文件')

    const created = await recordChanges(home, { observations: [observation()] })
    assert.equal(created.total, 1)
    assert.equal((await stat(ledgerFileOf(home))).isFile(), true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('并发/重复调用幂等：同时调两次，每个 childId 只留一条', async () => {
  const home = await makeHome()
  try {
    const observations = [
      observation({ childId: 'child-1', state: 'finished' }),
      observation({ childId: 'child-2', state: 'lost' }),
      observation({ childId: 'child-3', state: 'idle' }),
    ]
    const [first, second] = await Promise.all([
      recordChanges(home, { observations }),
      recordChanges(home, { observations }),
    ])
    assert.equal(first.added.length + second.added.length, 3, '两次调用加起来只记三条')
    assert.equal(first.total, 3)
    assert.equal(second.total, 3)

    const lines = await readLines(home)
    assert.equal(lines.length, 3)
    assert.deepEqual(lines.map((line) => line.childId).sort(), ['child-1', 'child-2', 'child-3'])

    // 第三次串行调用：什么都不会加
    const third = await recordChanges(home, { observations })
    assert.deepEqual(third.added, [])
    assert.equal(third.unchanged, 3)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('字段缺失写成 null（不许出现 undefined）', async () => {
  const home = await makeHome()
  try {
    const result = await recordChanges(home, {
      observations: [{ childId: 'child-only-id', state: 'unknown' }],
    })
    assert.equal(result.added.length, 1)
    const entry = result.added[0]
    assert.deepEqual(Object.keys(entry).sort(), [...FIELDS].sort())
    assert.equal(entry.sessionId, null)
    assert.equal(entry.label, null)
    assert.equal(entry.mode, null)
    assert.equal(entry.prevState, null)
    assert.equal(entry.why, '首次记录：未知')
    assert.equal(typeof entry.at, 'string')

    const line = (await readLines(home))[0]
    assert.deepEqual(line, entry, '落盘的与返回的逐字段一致')
    assert.equal(Object.values(line).some((value) => value === undefined), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('没有 childId 的观测没有身份，直接跳过（不记垃圾行）', async () => {
  const home = await makeHome()
  try {
    const result = await recordChanges(home, {
      observations: [{ sessionId: 'parent-1', childId: '', state: 'lost' }, null, 'x', observation({ childId: 'child-1' })],
    })
    assert.equal(result.added.length, 1)
    assert.equal(result.total, 1)
    assert.equal(result.added[0].childId, 'child-1')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('state 缺省记成 unknown（未知也是事实，不猜成别的）', async () => {
  const home = await makeHome()
  try {
    const result = await recordChanges(home, { observations: [{ childId: 'child-x', state: '' }] })
    assert.equal(result.added[0].state, 'unknown')
    assert.equal(result.added[0].prevState, null)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
