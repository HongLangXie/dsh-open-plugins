/**
 * 家族联动测试（`src/inventory.js` 的家族函数 + `src/retention.js` 的第 6 道闸门）。
 *
 * 这组断言锁的是"删父留子会制造孤儿"这个真实风险。实测本机：89 个父会话
 * （75 个已归档）名下挂 1664 个子会话（523 MB），而子会话里只有 6 个被标记归档。
 * 任何一条断言红了，都意味着可能留下找不到父的会话。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import {
  buildFamilies,
  expandFamilies,
  familyOf,
  normalizeSessionId,
  readSessionHeader,
} from '../src/inventory.js'
import { DAY_MS, selectExpired } from '../src/retention.js'
import { normalizeSettings } from '../src/settings.js'

const NOW = Date.UTC(2026, 10, 26, 0, 0, 0)
const OLD = NOW - 90 * DAY_MS

/** 造一条会话。默认：已归档、冷、不钉住、90 天没动。 */
function makeSession(id, overrides = {}) {
  return {
    id: `session-${id}`,
    bytes: 1000,
    mtimeMs: OLD,
    createdAt: OLD,
    archived: true,
    pinned: false,
    parentSession: null,
    origin: null,
    delegationDepth: 0,
    headerOk: true,
    ...overrides,
  }
}

const settingsOf = (patch = {}) => normalizeSettings({ retentionTier: '1m', ...patch })
const allCold = () => 'not-live'

/** 造一个"父 + N 个子"的家族。 */
function makeFamily(parentId, childSpecs) {
  const parent = makeSession(parentId, { delegationDepth: 0 })
  const children = childSpecs.map((spec) => makeSession(spec.id, {
    archived: spec.archived ?? false,
    parentSession: parent.id,
    origin: 'subagent',
    delegationDepth: 1,
    mtimeMs: spec.mtimeMs ?? OLD,
    pinned: spec.pinned ?? false,
  }))
  return [parent, ...children]
}

test('familyOf：从会话头取 parentSession / origin / delegationDepth，并统一 id 前缀', () => {
  const family = familyOf({
    parentSession: 'session-abc',
    origin: 'subagent',
    delegationDepth: 1,
  })
  assert.equal(family.parentSession, 'session-abc')
  assert.equal(family.origin, 'subagent')
  assert.equal(family.delegationDepth, 1)

  // 裸 uuid 的父会话要补前缀
  assert.equal(familyOf({ parentSession: 'abc' }).parentSession, 'session-abc')
  // 没有父会话
  assert.equal(familyOf({}).parentSession, null)
  // 头读不到
  assert.equal(familyOf(null).parentSession, null)
})

test('buildFamilies：把父与子孙归到同一个根，并按深度倒序', () => {
  const sessions = makeFamily('p1', [{ id: 'c1' }, { id: 'c2' }])
  const families = buildFamilies(sessions)
  assert.equal(families.size, 1)
  const family = families.get('session-p1')
  assert.ok(family, '根应该是 p1')
  assert.equal(family.ids.length, 3)
  // 深的先删：子会话（depth 1）要排在父（depth 0）前面
  assert.equal(family.ids[0].startsWith('session-c'), true, '子会话应排在父前面')
})

test('buildFamilies：父会话不存在时，子会话自成一根（不报错、不丢）', () => {
  const orphan = makeSession('c1', { parentSession: 'session-gone', delegationDepth: 1 })
  const families = buildFamilies([orphan])
  assert.equal(families.size, 1)
  assert.deepEqual(families.get('session-c1').ids, ['session-c1'])
})

test('expandFamilies：只往下展开，不往上带父会话', () => {
  const sessions = makeFamily('p1', [{ id: 'c1' }, { id: 'c2' }])
  const result = expandFamilies(sessions, ['session-c1'])
  // 删子会话不该顺手把父也删了
  assert.deepEqual(result.toDelete, ['session-c1'])
  assert.deepEqual(result.expanded, [])
})

test('expandFamilies：删父会话时带上全部子孙', () => {
  const sessions = makeFamily('p1', [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }])
  const result = expandFamilies(sessions, ['session-p1'])
  assert.equal(result.toDelete.length, 4)
  assert.equal(result.expanded.length, 3, '三个子会话算"被展开出来的"')
})

test('expandFamilies：多层家族也全部带上', () => {
  const root = makeSession('p1')
  const mid = makeSession('c1', { parentSession: root.id, delegationDepth: 1, archived: false })
  const leaf = makeSession('g1', { parentSession: mid.id, delegationDepth: 2, archived: false })
  const result = expandFamilies([root, mid, leaf], ['session-p1'])
  assert.equal(result.toDelete.length, 3)
  assert.ok(result.toDelete.includes('session-g1'), '孙会话也要带上')
})

test('第 6 道闸门：子会话未归档不阻碍整族删除（本机 1658/1664 就是这样）', () => {
  const sessions = makeFamily('p1', [{ id: 'c1', archived: false }, { id: 'c2', archived: false }])
  const result = selectExpired(sessions, { settings: settingsOf(), now: NOW, livenessOf: allCold })
  // 父会话是候选，familyIds 含整族
  const candidate = result.candidates.find((entry) => entry.id === 'session-p1')
  assert.ok(candidate, '父会话应进候选')
  assert.equal(candidate.familyIds.length, 3, '整族三个都带上')
})

test('第 6 道闸门：族里有一个活会话 → 整族不删', () => {
  const sessions = makeFamily('p1', [{ id: 'c1' }, { id: 'c2' }])
  const result = selectExpired(sessions, {
    settings: settingsOf(),
    now: NOW,
    // 只有子会话 c2 是活的
    livenessOf: (id) => (id === 'session-c2' ? 'running' : 'not-live'),
  })
  assert.equal(result.candidates.length, 0, '整族都不该删')
  const skip = result.skipped.find((entry) => entry.id === 'session-p1')
  assert.equal(skip.reason, 'family-blocked')
  assert.equal(skip.blockedBy, 'session-c2', '要指明是哪个成员挡住的')
  assert.equal(skip.blockedReason, 'liveness-running')
})

test('第 6 道闸门：族里有一个钉住的 → 整族不删', () => {
  const sessions = makeFamily('p1', [{ id: 'c1', pinned: true }])
  const result = selectExpired(sessions, { settings: settingsOf(), now: NOW, livenessOf: allCold })
  assert.equal(result.candidates.length, 0)
  const skip = result.skipped.find((entry) => entry.id === 'session-p1')
  assert.equal(skip.blockedReason, 'pinned')
})

test('第 6 道闸门：族里有一个归档状态读不到 → 整族不删', () => {
  const sessions = makeFamily('p1', [{ id: 'c1' }])
  sessions[1].archived = null
  const result = selectExpired(sessions, { settings: settingsOf(), now: NOW, livenessOf: allCold })
  assert.equal(result.candidates.length, 0)
  assert.equal(result.skipped.find((e) => e.id === 'session-p1').blockedReason, 'archived-unknown')
})

test('第 6 道闸门：族里有一个没到期 → 整族不删', () => {
  const sessions = makeFamily('p1', [{ id: 'c1', mtimeMs: NOW - 5 * DAY_MS }])
  const result = selectExpired(sessions, { settings: settingsOf(), now: NOW, livenessOf: allCold })
  assert.equal(result.candidates.length, 0)
  assert.equal(result.skipped.find((e) => e.id === 'session-p1').blockedReason, 'not-expired')
})

test('整族预算：按整族加总，不是按单条', () => {
  // 一族三个会话各 1000 B = 3000 B
  const sessions = makeFamily('p1', [{ id: 'c1' }, { id: 'c2' }])
  const result = selectExpired(sessions, {
    settings: settingsOf(),
    now: NOW,
    livenessOf: allCold,
    maxBytes: 5000,
  })
  const candidate = result.candidates.find((entry) => entry.id === 'session-p1')
  assert.ok(candidate)
  assert.equal(candidate.familyBytes, 3000)
  assert.equal(candidate.familySize, 3)
})

test('整族预算：一族超出预算就不进（但第一族永远进，否则永远删不掉）', () => {
  const sessions = makeFamily('p1', [{ id: 'c1' }, { id: 'c2' }])
  const result = selectExpired(sessions, {
    settings: settingsOf(),
    now: NOW,
    livenessOf: allCold,
    maxBytes: 100,
  })
  assert.equal(result.candidates.length, 1, '第一族永远进')
  assert.equal(result.candidates[0].familyBytes, 3000, '即使超预算')
})

test('totals.sessionsToDelete 统计整族展开后的会话数', () => {
  const sessions = [
    ...makeFamily('p1', [{ id: 'c1' }, { id: 'c2' }]),
    ...makeFamily('p2', [{ id: 'd1' }]),
  ]
  const result = selectExpired(sessions, { settings: settingsOf(), now: NOW, livenessOf: allCold })
  // p1 族 3 个 + p2 族 2 个 = 5
  assert.equal(result.totals.sessionsToDelete, 5)
  assert.equal(result.candidates.length, 2, '候选是 2 个族根')
})

test('非家族会话（没有子会话）行为不变：候选就是它自己', () => {
  const solo = makeSession('solo')
  const result = selectExpired([solo], { settings: settingsOf(), now: NOW, livenessOf: allCold })
  assert.equal(result.candidates.length, 1)
  assert.deepEqual(result.candidates[0].familyIds, ['session-solo'])
  assert.equal(result.candidates[0].familySize, 1)
})

test('readSessionHeader：能从真实的多帧 zstd 会话文件里读出 parentSession', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'session-gc-family-'))
  try {
    const logFile = path.join(home, 'session.v4.jsonl.zstd')
    const header = {
      type: 'session',
      version: 4,
      id: 'child-1',
      parentSession: 'session-parent-1',
      origin: 'subagent',
      delegationDepth: 1,
    }
    // 模拟真实格式：头一帧 + 数据一帧，分别压缩后拼接
    const frame1 = zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'))
    const frame2 = zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'user/message', text: 'x'.repeat(5000) })}\n`, 'utf8'))
    await writeFile(logFile, Buffer.concat([frame1, frame2]))

    const read = await readSessionHeader(logFile)
    assert.equal(read.id, 'child-1')
    assert.equal(read.parentSession, 'session-parent-1')
    assert.equal(read.delegationDepth, 1)
    assert.equal(familyOf(read).parentSession, 'session-parent-1')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('readSessionHeader：文件坏掉时返回 null（不是抛错，也不能当成"没有父"）', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'session-gc-family-'))
  try {
    const logFile = path.join(home, 'broken.zstd')
    await writeFile(logFile, Buffer.from('this is not zstd at all'))
    assert.equal(await readSessionHeader(logFile), null)
    assert.equal(await readSessionHeader(path.join(home, 'missing.zstd')), null)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('normalizeSessionId 对父会话 id 也生效（裸 uuid 与带前缀等价）', () => {
  assert.equal(normalizeSessionId('abc'), 'session-abc')
  assert.equal(normalizeSessionId('session-abc'), 'session-abc')
})
