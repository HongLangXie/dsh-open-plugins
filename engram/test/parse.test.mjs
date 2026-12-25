/**
 * 解析与身份：Markdown 条目解析、规范化、内容哈希。
 *
 * 守的风险：使用者手改 Markdown 之后条目身份漂移（同一条算出两个 id），
 * 以及"注释被当成记忆"（文件里写说明文字，结果被注入系统提示词）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { findEntry, hashEntry, normalizeEntry, parseEntries, renderEntries } from '../src/parse.js'

test('normalizeEntry：去 BOM、CRLF→LF、折叠空白、去行首标记与行尾句号', () => {
  assert.equal(normalizeEntry('\uFEFF- 报数字\r\n不报形容词。'), '报数字 不报形容词')
  assert.equal(normalizeEntry('*   先拆后做  '), '先拆后做')
  assert.equal(normalizeEntry('+ 直接做；'), '直接做')
})

test('normalizeEntry 幂等：同一条记忆反复规范化结果不变', () => {
  const once = normalizeEntry('- 排查类任务：先确认开关在当前板型是否生效。')
  const twice = normalizeEntry(once)
  assert.equal(twice, once)
})

test('hashEntry：规范化后相同 → id 相同；差一个字 → id 不同', () => {
  assert.equal(hashEntry('- 报数字不报形容词。'), hashEntry('报数字不报形容词'))
  assert.notEqual(hashEntry('报数字不报形容词'), hashEntry('报数字不报形容词啊'))
})

test('parseEntries：只认 - * + 开头的行，标题/引用/散句都不算', () => {
  const md = [
    '# 标题不算',
    '',
    '> 引用不算',
    '',
    '散句不算',
    '',
    '- 第一条',
    '* 第二条',
    '+ 第三条',
    '  - 缩进的也算',
    '',
  ].join('\n')
  const entries = parseEntries(md)
  assert.equal(entries.length, 4)
  assert.deepEqual(entries.map((entry) => entry.text), ['第一条', '第二条', '第三条', '缩进的也算'])
  assert.equal(entries[0].line, 7)
})

test('parseEntries：空行、只有标记没有正文的行被跳过', () => {
  assert.deepEqual(parseEntries('- \n-   \n-\n'), [])
  assert.deepEqual(parseEntries(''), [])
  assert.deepEqual(parseEntries(undefined), [])
})

test('parseEntries：重复条目保留（去重是写入层的责任，解析层不擅自吞）', () => {
  const entries = parseEntries('- 同一条\n- 同一条\n')
  assert.equal(entries.length, 2)
  assert.equal(entries[0].id, entries[1].id)
})

test('renderEntries：标题 + 说明 + 条目，末尾有换行', () => {
  const out = renderEntries(['甲', { text: '乙' }], { title: 'T', note: 'N' })
  assert.equal(out, '# T\n\n> N\n\n- 甲\n- 乙\n')
})

test('renderEntries：没有说明时不写引用行', () => {
  assert.equal(renderEntries(['甲'], { title: 'T' }), '# T\n\n- 甲\n')
})

test('findEntry：按 id 精确命中', () => {
  const entries = parseEntries('- 甲\n- 乙\n')
  const hit = findEntry(entries, { id: entries[1].id })
  assert.equal(hit?.entry.text, '乙')
  assert.equal(hit?.index, 1)
})

test('findEntry：按文本先精确、再退化成包含匹配', () => {
  const entries = parseEntries('- 报数字不报形容词\n- 先拆后做\n')
  assert.equal(findEntry(entries, { text: '先拆后做' })?.entry.text, '先拆后做')
  assert.equal(findEntry(entries, { text: '报数字' })?.entry.text, '报数字不报形容词')
})

test('findEntry：找不到返回 null，空查询也返回 null', () => {
  const entries = parseEntries('- 甲\n')
  assert.equal(findEntry(entries, { id: 'nope' }), null)
  assert.equal(findEntry(entries, { text: '不存在' }), null)
  assert.equal(findEntry(entries, {}), null)
})
