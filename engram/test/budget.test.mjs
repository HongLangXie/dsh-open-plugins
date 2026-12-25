/**
 * 注入预算：1200 字符 / 12 条 / 单条 100 字符。
 *
 * 守的风险：把上下文塞爆（系统提示词每个请求都付 token），以及"静默截断"——
 * 使用者以为记忆都在，实际被砍掉一半却没人说。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { renderSection, selectForInjection } from '../src/budget.js'
import { DEFAULT_MAX_CHARS, DEFAULT_MAX_CHARS_PER_ENTRY, DEFAULT_MAX_ENTRIES, normalizeSettings } from '../src/settings.js'

const settings = normalizeSettings({}, { DSH_HOME: 'C:\\dsh-home' })

function makeEntries(count, textLength = 20) {
  return Array.from({ length: count }, (_, i) => ({
    id: `id-${i}`,
    text: `${String(i).padStart(2, '0')}${'字'.repeat(Math.max(0, textLength - 2))}`,
    weight: 1,
    updatedAt: null,
  }))
}

test('默认预算：1200 字符 / 12 条 / 单条 100 字符', () => {
  assert.equal(settings.maxChars, DEFAULT_MAX_CHARS)
  assert.equal(settings.maxEntries, DEFAULT_MAX_ENTRIES)
  assert.equal(settings.maxCharsPerEntry, DEFAULT_MAX_CHARS_PER_ENTRY)
  assert.equal(DEFAULT_MAX_CHARS, 1200)
  assert.equal(DEFAULT_MAX_ENTRIES, 12)
  assert.equal(DEFAULT_MAX_CHARS_PER_ENTRY, 100)
})

test('selectForInjection：条数上限生效，超出计入 dropped', () => {
  const result = selectForInjection(makeEntries(20, 10), { maxChars: 10000, maxEntries: 12, maxCharsPerEntry: 100 })
  assert.equal(result.lines.length, 12)
  assert.equal(result.dropped, 8)
})

test('selectForInjection：字符上限生效，装不下就 dropped', () => {
  const result = selectForInjection(makeEntries(20, 50), { maxChars: 200, maxEntries: 100, maxCharsPerEntry: 100 })
  assert.ok(result.used <= 200)
  assert.ok(result.dropped > 0)
})

test('selectForInjection：单条超长被截断并计数', () => {
  const result = selectForInjection([{ id: 'a', text: '字'.repeat(300), weight: 1 }], {
    maxChars: 1200,
    maxEntries: 12,
    maxCharsPerEntry: 100,
  })
  assert.equal(result.truncated, 1)
  assert.equal(result.lines[0].length, 102) // "- " + 99 字 + "…"
  assert.ok(result.lines[0].endsWith('…'))
})

test('selectForInjection：按权重降序，权重相同按更新时间降序', () => {
  const entries = [
    { id: 'low', text: '低权重', weight: 0.5, updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'high', text: '高权重', weight: 2, updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'new', text: '新条目', weight: 1, updatedAt: '2026-12-01T00:00:00Z' },
    { id: 'old', text: '旧条目', weight: 1, updatedAt: '2026-01-01T00:00:00Z' },
  ]
  const result = selectForInjection(entries, { maxChars: 1200, maxEntries: 12, maxCharsPerEntry: 100 })
  assert.deepEqual(result.lines, ['- 高权重', '- 新条目', '- 旧条目', '- 低权重'])
})

test('selectForInjection：空输入与脏输入不抛', () => {
  assert.deepEqual(selectForInjection([], { maxChars: 100, maxEntries: 5, maxCharsPerEntry: 50 }).lines, [])
  assert.deepEqual(selectForInjection(null, { maxChars: 100, maxEntries: 5, maxCharsPerEntry: 50 }).lines, [])
  const dirty = selectForInjection([null, { text: '' }, { text: '  ' }, { text: '甲' }], {
    maxChars: 100,
    maxEntries: 5,
    maxCharsPerEntry: 50,
  })
  assert.deepEqual(dirty.lines, ['- 甲'])
})

test('renderSection：有记忆时带标题与条目', () => {
  const text = renderSection({ entries: [{ id: 'a', text: '报数字不报形容词', weight: 1 }], settings })
  assert.match(text, /使用者记忆/)
  assert.match(text, /- 报数字不报形容词/)
})

test('renderSection：没有记忆也没有待确认 → 空串（注册表会过滤掉）', () => {
  assert.equal(renderSection({ entries: [], pendingCount: 0, settings }), '')
})

test('renderSection：只有待确认 → 只留一行说明，不把未确认的当铁律', () => {
  const text = renderSection({ entries: [], pendingCount: 3, settings })
  assert.match(text, /3 条待确认/)
  assert.equal(text.includes('- '), false)
})

test('renderSection：被裁掉的条数写进说明，不静默截断', () => {
  const text = renderSection({ entries: makeEntries(20, 10), settings })
  assert.match(text, /另有 8 条记忆未注入/)
})

test('renderSection：截断条数写进说明', () => {
  const text = renderSection({ entries: [{ id: 'a', text: '字'.repeat(300), weight: 1 }], settings })
  assert.match(text, /1 条因过长被截断/)
})

test('renderSection：接管 preface 时正文排在记忆之前', () => {
  const text = renderSection({
    entries: [{ id: 'a', text: '甲', weight: 1 }],
    settings,
    prefaceText: '## 常设指令\n\n先拆后做',
  })
  assert.ok(text.indexOf('常设指令') < text.indexOf('使用者记忆'))
})

test('renderSection：任何异常都返回空串（组装期抛异常会打死每个请求）', () => {
  const broken = {
    get maxChars() {
      throw new Error('boom')
    },
  }
  assert.equal(renderSection({ entries: [{ id: 'a', text: '甲' }], settings: broken }), '')
})
