/**
 * Body formats: how a downloaded body becomes readable text.
 *
 * The contract is deliberately lopsided: Markdown comes back **untouched**,
 * while the three rich-text encodings are only ever degraded to text - never
 * deserialised - because a half-guessed round-trip would corrupt the note.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  decodeEntities, detectFormat, sanitizeText, stripMarkup, toPlainText, truncateText,
} from '../src/parse.js'

test('格式判定：.md 后缀优先（哪怕正文像 XML）', () => {
  assert.deepEqual(detectFormat({ name: '周报.md', body: '<?xml version="1.0"?><note/>' }), { format: 'md', from: 'name' })
  assert.equal(detectFormat({ name: 'README.MD', body: '# hi' }).format, 'md')
})

test('格式判定：非 md 时 <?xml → xml、{ → json、都不是 → 老 HTML', () => {
  assert.equal(detectFormat({ name: 'a.note', body: '<?xml version="1.0"?><note><p>x</p></note>' }).format, 'xml')
  assert.equal(detectFormat({ name: 'a.note', body: '{"blocks":[]}' }).format, 'json')
  assert.equal(detectFormat({ name: 'a.note', body: '<html><body>x</body></html>' }).format, 'html')
  assert.equal(detectFormat({ name: 'a.note', body: '就是一段没有标签的字' }).format, 'html')
})

test('格式判定：没有文件名时按内容嗅探，纯文本算 Markdown', () => {
  const sniffed = detectFormat({ name: '', body: '# 标题\n\n纯文本' })
  assert.equal(sniffed.format, 'md')
  assert.equal(sniffed.from, 'content')
  assert.equal(detectFormat({ name: '', body: '<?xml version="1.0"?><note/>' }).format, 'xml')
  assert.equal(detectFormat({ name: '', body: '<p>hi</p>' }).format, 'html')
})

test('Markdown 原样返回：绝不为了"干净"去剥标记', () => {
  const source = '# 标题\n\n- 一\n- 二\n\n**加粗** 与 `code`'
  assert.equal(toPlainText(source, 'md'), source)
})

test('XML 富文本降级：段落变行、实体解码、不剩标签', () => {
  const body = '<?xml version="1.0" encoding="UTF-8"?><note><p>第一段 &amp; 内容</p><p>第二段</p></note>'
  const text = toPlainText(body, 'xml')
  assert.ok(text.includes('第一段 & 内容'), `实际：${text}`)
  assert.ok(text.includes('第二段'))
  assert.ok(!text.includes('<'), '不许剩下标签')
  assert.ok(text.split('\n').length >= 2, '段落要分行')
})

test('JSON 富文本降级：只取可见文字，跳过 id/type 之类元数据', () => {
  const body = JSON.stringify({
    id: 'doc-1',
    type: 'note',
    blocks: [
      { type: 'p', text: '甲段落' },
      { type: 'p', text: '乙段落' },
    ],
  })
  const text = toPlainText(body, 'json')
  assert.ok(text.includes('甲段落'))
  assert.ok(text.includes('乙段落'))
  assert.ok(!text.includes('doc-1'), 'id 不该被当成正文')
  assert.ok(!text.includes('"type"'))
})

test('JSON 解析失败时退回按标记处理，不抛错', () => {
  const text = toPlainText('{ 这不是 JSON <p>但有标签</p>', 'json')
  assert.ok(text.includes('但有标签'))
})

test('老 HTML 降级：<br> 变行、&amp; 解码', () => {
  const body = '<html><body><p>a&amp;b</p><br/><p>c</p></body></html>'
  const text = toPlainText(body, 'html')
  assert.ok(text.includes('a&b'))
  assert.ok(text.includes('c'))
  assert.ok(!text.includes('<p>'))
})

test('stripMarkup / decodeEntities：注释、script、数字实体都能处理', () => {
  assert.equal(stripMarkup('<div>a<!-- 隐藏 -->b<script>x()</script>c</div>').trim(), 'abc')
  assert.equal(decodeEntities('&#65;&#x42;&nbsp;&unknown;'), 'AB &unknown;')
})

test('sanitizeText：CRLF 归一、三个以上空行压成两行', () => {
  assert.equal(sanitizeText('a\r\n\r\n\r\n\r\nb'), 'a\n\nb')
  assert.equal(sanitizeText('  x  \n'), 'x')
})

test('truncateText：超限截断并报总长，不超限原样', () => {
  const short = truncateText('abc', 10)
  assert.deepEqual(short, { text: 'abc', truncated: false, totalChars: 3 })
  const cut = truncateText('abcdef', 4)
  assert.equal(cut.text, 'abcd')
  assert.equal(cut.truncated, true)
  assert.equal(cut.totalChars, 6)
})
