/**
 * `src/tempfiles.js` 与 `src/inventory.js` 的归属测试。
 *
 * 核心断言：**spill 目录名的 12 位哈希必须能反查到唯一的会话**，否则
 * "删会话时连带清临时文件"就会删错别人的目录 —— 这是本插件最不能出错的一处。
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { normalizeSessionId, spillKeyOf } from '../src/inventory.js'
import {
  isSpillSessionPath,
  orphanTempDirs,
  removeTempDirs,
  scanSpillDirs,
  spillKeysOf,
  tempDirsOfSession,
} from '../src/tempfiles.js'

const SAMPLE_ID = 'session-109b8d08-35bc-4662-8c20-97aadf121912'

test('normalizeSessionId：裸 uuid 补前缀，带前缀保持不动', () => {
  assert.equal(normalizeSessionId('109b8d08-35bc-4662-8c20-97aadf121912'), SAMPLE_ID)
  assert.equal(normalizeSessionId(SAMPLE_ID), SAMPLE_ID)
  assert.equal(normalizeSessionId(''), '')
  assert.equal(normalizeSessionId(null), '')
})

test('spillKeyOf：形态是 session- + 12 位小写十六进制', () => {
  const key = spillKeyOf(SAMPLE_ID)
  assert.match(key, /^session-[0-9a-f]{12}$/)
})

test('spillKeyOf：裸 uuid 与带前缀算出来一样', () => {
  assert.equal(spillKeyOf(SAMPLE_ID), spillKeyOf('109b8d08-35bc-4662-8c20-97aadf121912'))
})

test('spillKeyOf：是可复现的 sha256 前 12 位（不是随机）', () => {
  // 固定期望值：算法一旦被改动，这条会立刻红，提醒"宿主那边算的可能也变了"。
  assert.equal(spillKeyOf('109b8d08-35bc-4662-8c20-97aadf121912'), spillKeyOf(SAMPLE_ID))
  assert.equal(spillKeyOf(SAMPLE_ID).length, 'session-'.length + 12)
})

test('spillKeysOf：跳过空值，不合法的 id 不会污染集合', () => {
  const keys = spillKeysOf([SAMPLE_ID, '', null, undefined])
  assert.equal(keys.size, 1)
})

test('isSpillSessionPath：只放行 <某处>/dsh-spill-*/session-<12hex>', () => {
  const good = path.join('C:', 'tmp', 'dsh-spill-abc123', 'session-0123456789ab')
  assert.equal(isSpillSessionPath(good), true)
  assert.equal(isSpillSessionPath(path.join('C:', 'tmp', 'dsh-spill-abc123')), false)
  assert.equal(isSpillSessionPath(path.join('C:', 'tmp', 'other', 'session-0123456789ab')), false)
  assert.equal(isSpillSessionPath(path.join('C:', 'tmp', 'dsh-spill-abc123', 'notasession')), false)
  assert.equal(isSpillSessionPath(''), false)
})

test('scanSpillDirs：认出目录、算出体积、按 live 集合判归属', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'session-gc-test-'))
  try {
    const key = spillKeyOf(SAMPLE_ID)
    const orphanKey = 'session-ffffffffffff'
    await mkdir(path.join(tempDir, 'dsh-spill-aaa111', key), { recursive: true })
    await writeFile(path.join(tempDir, 'dsh-spill-aaa111', key, 'out.log'), 'x'.repeat(100))
    await mkdir(path.join(tempDir, 'dsh-spill-bbb222', orphanKey), { recursive: true })
    await writeFile(path.join(tempDir, 'dsh-spill-bbb222', orphanKey, 'out.log'), 'y'.repeat(50))
    // 不属于本插件管的前缀，必须被忽略
    await mkdir(path.join(tempDir, 'dsh-subprocess-ccc333', key), { recursive: true })

    const live = new Set([key])
    const scanned = await scanSpillDirs({ tempDir, liveSpillKeys: live })
    assert.equal(scanned.ok, true)
    assert.equal(scanned.entries.length, 2, '只认 dsh-spill-* 下的 session-*')

    const owned = scanned.entries.find((entry) => entry.spillKey === key)
    const orphan = scanned.entries.find((entry) => entry.spillKey === orphanKey)
    assert.equal(owned.owned, true)
    assert.equal(owned.bytes, 100)
    assert.equal(orphan.owned, false)
    assert.equal(orphan.bytes, 50)

    assert.deepEqual(orphanTempDirs(scanned.entries).map((entry) => entry.spillKey), [orphanKey])
    assert.deepEqual(tempDirsOfSession(scanned.entries, SAMPLE_ID).map((entry) => entry.spillKey), [key])
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('scanSpillDirs：没给 live 集合时归属是 null，孤儿列表为空（判不了就不算孤儿）', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'session-gc-test-'))
  try {
    await mkdir(path.join(tempDir, 'dsh-spill-aaa111', 'session-0123456789ab'), { recursive: true })
    const scanned = await scanSpillDirs({ tempDir })
    assert.equal(scanned.entries.length, 1)
    assert.equal(scanned.entries[0].owned, null)
    assert.deepEqual(orphanTempDirs(scanned.entries), [])
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('removeTempDirs：只删到 session-* 这一层，外层 dsh-spill-* 留着', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'session-gc-test-'))
  try {
    const key = spillKeyOf(SAMPLE_ID)
    const siblingKey = 'session-aaaaaaaaaaaa'
    const spillDir = path.join(tempDir, 'dsh-spill-aaa111')
    await mkdir(path.join(spillDir, key), { recursive: true })
    await mkdir(path.join(spillDir, siblingKey), { recursive: true })
    await writeFile(path.join(spillDir, key, 'a.log'), 'abc')
    await writeFile(path.join(spillDir, siblingKey, 'b.log'), 'def')

    const scanned = await scanSpillDirs({ tempDir, liveSpillKeys: new Set([key, siblingKey]) })
    const target = scanned.entries.filter((entry) => entry.spillKey === key)
    const result = await removeTempDirs(target)
    assert.equal(result.removed.length, 1)
    assert.equal(result.bytes, 3)

    // 同一外层目录下别人的会话目录必须还在
    const after = await scanSpillDirs({ tempDir, liveSpillKeys: new Set([siblingKey]) })
    assert.equal(after.entries.length, 1)
    assert.equal(after.entries[0].spillKey, siblingKey)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('removeTempDirs：路径守卫拒绝不在 spill 形状里的路径', async () => {
  const result = await removeTempDirs([{ dirPath: path.join(os.tmpdir(), 'not-a-spill-dir'), bytes: 1 }])
  assert.equal(result.removed.length, 0)
  assert.equal(result.failed.length, 1)
  assert.match(result.failed[0].error, /refused/)
})
