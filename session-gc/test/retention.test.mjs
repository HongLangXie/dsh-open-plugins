/**
 * `src/retention.js` 的判据测试。
 *
 * 这个文件是本插件最需要被盯住的地方（判错了就是删错会话），所以测试覆盖
 * **五道闸门逐条 + 顺序 + 上限**，而不只是"能跑通"。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  ageDaysOf,
  DAY_MS,
  describeSelection,
  formatBytes,
  selectExpired,
} from '../src/retention.js'
import { normalizeSettings } from '../src/settings.js'

const NOW = Date.UTC(2026, 10, 26, 0, 0, 0)

/** 造一条会话：默认已归档、冷、不钉住、60 天前。 */
function makeSession(overrides = {}) {
  return {
    id: 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    title: 't',
    bytes: 1024,
    mtimeMs: NOW - 60 * DAY_MS,
    createdAt: NOW - 90 * DAY_MS,
    archived: true,
    pinned: false,
    ...overrides,
  }
}

const settingsOf = (patch = {}) => normalizeSettings({ retentionTier: '1m', ...patch })
const allCold = () => 'not-live'

test('ageDaysOf: 默认用 mtime，切成 createdAt 时用创建时间', () => {
  const session = makeSession()
  assert.equal(Math.round(ageDaysOf(session, 'mtime', NOW)), 60)
  assert.equal(Math.round(ageDaysOf(session, 'createdAt', NOW)), 90)
})

test('ageDaysOf: createdAt 缺失时退回 mtime（不是 0 岁也不是无限老）', () => {
  const session = makeSession({ createdAt: null })
  assert.equal(Math.round(ageDaysOf(session, 'createdAt', NOW)), 60)
})

test('ageDaysOf: 时钟倒退按 0 算，不出负数', () => {
  const session = makeSession({ mtimeMs: NOW + 10 * DAY_MS, createdAt: null })
  assert.equal(ageDaysOf(session, 'mtime', NOW), 0)
})

test('闸门 1：未归档的会话一条都不删', () => {
  const result = selectExpired([makeSession({ archived: false })], {
    settings: settingsOf(),
    now: NOW,
    livenessOf: allCold,
  })
  assert.equal(result.candidates.length, 0)
  assert.equal(result.skipped[0].reason, 'not-archived')
})

test('闸门 2：归档状态未知（null）一律不删', () => {
  const result = selectExpired([makeSession({ archived: null })], {
    settings: settingsOf(),
    now: NOW,
    livenessOf: allCold,
  })
  assert.equal(result.candidates.length, 0)
  assert.equal(result.skipped[0].reason, 'archived-unknown')
})

test('闸门 3：活会话不删（三种状态分别拦住）', () => {
  for (const state of ['running', 'idle-live', 'unknown']) {
    const result = selectExpired([makeSession()], {
      settings: settingsOf(),
      now: NOW,
      livenessOf: () => state,
    })
    assert.equal(result.candidates.length, 0, `${state} 不该被删`)
    assert.equal(result.skipped[0].reason, `liveness-${state}`)
  }
})

test('闸门 3 的默认值：不传判活函数等于全部未知，一条都不删', () => {
  const result = selectExpired([makeSession()], { settings: settingsOf(), now: NOW })
  assert.equal(result.candidates.length, 0)
  assert.equal(result.skipped[0].reason, 'liveness-unknown')
})

test('闸门 4：钉住的会话不删', () => {
  const result = selectExpired([makeSession({ pinned: true })], {
    settings: settingsOf(),
    now: NOW,
    livenessOf: allCold,
  })
  assert.equal(result.candidates.length, 0)
  assert.equal(result.skipped[0].reason, 'pinned')
})

test('闸门 5：没到档位天数的会话不删', () => {
  const young = makeSession({ mtimeMs: NOW - 10 * DAY_MS, createdAt: null })
  const result = selectExpired([young], {
    settings: settingsOf({ retentionTier: '1m' }),
    now: NOW,
    livenessOf: allCold,
  })
  assert.equal(result.candidates.length, 0)
  assert.equal(result.skipped[0].reason, 'not-expired')
})

test('档位 off：即使全都满足也不删，且不算"候选"', () => {
  const result = selectExpired([makeSession()], {
    settings: settingsOf({ retentionTier: 'off' }),
    now: NOW,
    livenessOf: allCold,
  })
  assert.equal(result.candidates.length, 0)
  assert.equal(result.tier, null)
  assert.match(describeSelection(result), /不自动删除/)
})

test('六档位边界：59 天的会话在 1 个月档删、在 3 个月档留', () => {
  const session = makeSession({ mtimeMs: NOW - 59 * DAY_MS, createdAt: null })
  const atOneMonth = selectExpired([session], {
    settings: settingsOf({ retentionTier: '1m' }),
    now: NOW,
    livenessOf: allCold,
  })
  const atThreeMonths = selectExpired([session], {
    settings: settingsOf({ retentionTier: '3m' }),
    now: NOW,
    livenessOf: allCold,
  })
  assert.equal(atOneMonth.candidates.length, 1)
  assert.equal(atThreeMonths.candidates.length, 0)
})

test('闸门顺序：未归档 + 活会话同时命中时，报最根本的「未归档」', () => {
  const result = selectExpired([makeSession({ archived: false })], {
    settings: settingsOf(),
    now: NOW,
    livenessOf: () => 'running',
  })
  assert.equal(result.skipped[0].reason, 'not-archived')
})

test('上限：超过单轮条数时截断，并报出"留到下一轮"的数量', () => {
  const sessions = Array.from({ length: 10 }, (_, index) => makeSession({ id: `session-${index}`, bytes: 100 }))
  const result = selectExpired(sessions, {
    settings: settingsOf(),
    now: NOW,
    livenessOf: allCold,
    maxSessions: 3,
  })
  assert.equal(result.candidates.length, 3)
  assert.equal(result.truncated.sessions, 7)
  assert.equal(result.truncated.bytes, 700)
})

test('上限：字节上限约束的是「一轮做多少」，不是「多大的东西不许删」', () => {
  const sessions = [
    makeSession({ id: 'session-big', bytes: 900 }),
    makeSession({ id: 'session-small', bytes: 50 }),
  ]
  const result = selectExpired(sessions, {
    settings: settingsOf(),
    now: NOW,
    livenessOf: allCold,
    maxBytes: 100,
  })
  // 单会话超过整轮预算时，它仍然要能进：否则使用者永远删不掉那个最占地方的东西。
  assert.deepEqual(result.candidates.map((s) => s.id), ['session-big'])
})

test('上限：预算是累计的，装不下就留到下一轮', () => {
  const sessions = [
    makeSession({ id: 'session-1', bytes: 60 }),
    makeSession({ id: 'session-2', bytes: 60 }),
    makeSession({ id: 'session-3', bytes: 60 }),
  ]
  const result = selectExpired(sessions, {
    settings: settingsOf(),
    now: NOW,
    livenessOf: allCold,
    maxBytes: 150,
  })
  // 60 + 60 = 120 ≤ 150；再加 60 就 180 > 150，所以前两个进、第三个留到下一轮。
  assert.equal(result.candidates.length, 2)
  assert.equal(result.truncated.sessions, 1)
})

test('排序：候选按体积降序（先删大的更省空间）', () => {
  const sessions = [
    makeSession({ id: 'session-small', bytes: 10 }),
    makeSession({ id: 'session-big', bytes: 999 }),
  ]
  const result = selectExpired(sessions, {
    settings: settingsOf(),
    now: NOW,
    livenessOf: allCold,
  })
  assert.deepEqual(result.candidates.map((s) => s.id), ['session-big', 'session-small'])
})

test('describeSelection 在有截断时说清还有多少留到下一轮', () => {
  const sessions = Array.from({ length: 4 }, (_, index) => makeSession({ id: `session-${index}`, bytes: 100 }))
  const result = selectExpired(sessions, {
    settings: settingsOf(),
    now: NOW,
    livenessOf: allCold,
    maxSessions: 2,
  })
  assert.match(describeSelection(result), /留到下一轮/)
})

test('formatBytes 三档都对', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(2048), '2.0 KB')
  assert.equal(formatBytes(3 * 1024 * 1024), '3.0 MB')
})
