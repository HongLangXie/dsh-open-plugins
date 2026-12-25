/**
 * Offline tests for the Markdown parser (`src/markdown.js`): block shapes,
 * inline runs, and the "degrade, never lose content" rules.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseMarkdown, parseInline, parseWithSource } from '../src/markdown.js'

test('headings: levels 1 to 6 keep their level and inline runs', () => {
  const blocks = parseMarkdown('# one\n## two\n### three\n#### four\n##### five\n###### six')
  assert.deepEqual(
    blocks.map((b) => [b.type, b.level]),
    Array.from({ length: 6 }, (_, n) => ['heading', n + 1]),
  )
  assert.deepEqual(blocks[0].runs, [{ text: 'one' }])
})

test('heading: closing hashes are stripped, no space means paragraph', () => {
  assert.deepEqual(parseMarkdown('## Title ##'), [
    { type: 'heading', level: 2, runs: [{ text: 'Title' }] },
  ])
  assert.deepEqual(parseMarkdown('#notaheading'), [
    { type: 'paragraph', runs: [{ text: '#notaheading' }] },
  ])
})

test('paragraphs: a blank line splits, inner newlines are kept', () => {
  const blocks = parseMarkdown('first line\nsecond line\n\nnext para')
  assert.equal(blocks.length, 2)
  // 保留换行是刻意的：账号/密码/命令这类笔记一行一条，合并成空格就没法看了
  assert.deepEqual(blocks[0], { type: 'paragraph', runs: [{ text: 'first line\nsecond line' }] })
  assert.deepEqual(blocks[1], { type: 'paragraph', runs: [{ text: 'next para' }] })
})

test('paragraph: a trailing two-space break is trimmed, the newline stays', () => {
  assert.deepEqual(parseMarkdown('foo  \nbar'), [
    { type: 'paragraph', runs: [{ text: 'foo\nbar' }] },
  ])
})

test('inline: bold, italic, code, strike and link', () => {
  assert.deepEqual(parseInline('**b** *i* `c` ~~s~~ [l](https://x.com/a)'), [
    { text: 'b', bold: true },
    { text: ' ' },
    { text: 'i', italic: true },
    { text: ' ' },
    { text: 'c', code: true },
    { text: ' ' },
    { text: 's', strike: true },
    { text: ' ' },
    { text: 'l', link: 'https://x.com/a' },
  ])
})

test('inline: underscore italic, and snake_case stays literal', () => {
  assert.deepEqual(parseInline('_it_'), [{ text: 'it', italic: true }])
  assert.deepEqual(parseInline('snake_case_name'), [{ text: 'snake_case_name' }])
})

test('inline: adjacent runs of the same style merge, nesting composes', () => {
  assert.deepEqual(parseInline('**a****b**'), [{ text: 'ab', bold: true }])
  assert.deepEqual(parseInline('**bold *and italic***'), [
    { text: 'bold ', bold: true },
    { text: 'and italic', bold: true, italic: true },
  ])
})

test('inline: code spans win over emphasis and keep the text raw', () => {
  assert.deepEqual(parseInline('`**not bold**`'), [{ text: '**not bold**', code: true }])
})

test('inline: unsafe link schemes stay literal, never become a link', () => {
  assert.deepEqual(parseInline('[x](javascript:alert(1))'), [{ text: '[x](javascript:alert(1))' }])
})

test('inline: backslash escapes the next character', () => {
  assert.deepEqual(parseInline('\\*not italic\\*'), [{ text: '*not italic*' }])
  assert.deepEqual(parseInline('a\\\\b'), [{ text: 'a\\b' }])
})

test('code: fenced block keeps language, body and blank lines', () => {
  const blocks = parseMarkdown('```js\nconst a = 1\n\nconst b = 2\n```')
  assert.deepEqual(blocks, [
    { type: 'code', lang: 'js', text: 'const a = 1\n\nconst b = 2' },
  ])
})

test('code: a bare fence has lang "" and swallows markdown inside', () => {
  assert.deepEqual(parseMarkdown('```\n# not a heading\n- not a list\n```'), [
    { type: 'code', lang: '', text: '# not a heading\n- not a list' },
  ])
})

test('list: unordered nesting uses 2 spaces per level', () => {
  const blocks = parseMarkdown('- a\n  - b\n    - c\n* d')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'list')
  assert.equal(blocks[0].ordered, false)
  assert.deepEqual(
    blocks[0].items.map((it) => [it.level, it.runs[0].text]),
    [[0, 'a'], [1, 'b'], [2, 'c'], [0, 'd']],
  )
})

test('list: ordered list is ordered and markers may be 1. or 1)', () => {
  const blocks = parseMarkdown('1. one\n2. two\n')
  assert.deepEqual(blocks[0].ordered, true)
  assert.deepEqual(blocks[0].items.map((it) => it.runs[0].text), ['one', 'two'])
  assert.equal(parseMarkdown('1) solo')[0].ordered, true)
})

test('list: a blank line between items keeps one list, and items keep runs', () => {
  const blocks = parseMarkdown('- **a**\n\n- b')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].items.length, 2)
  assert.deepEqual(blocks[0].items[0].runs, [{ text: 'a', bold: true }])
})

test('quote: consecutive lines merge into one block joined by newlines', () => {
  assert.deepEqual(parseMarkdown('> line one\n> line two\n\nafter'), [
    { type: 'quote', runs: [{ text: 'line one\nline two' }] },
    { type: 'paragraph', runs: [{ text: 'after' }] },
  ])
})

test('table: GFM header, delimiter and body rows', () => {
  const blocks = parseMarkdown('| a | b |\n| --- | :--: |\n| 1 | **2** |\n| 3 | 4 |')
  assert.equal(blocks.length, 1)
  const t = blocks[0]
  assert.equal(t.type, 'table')
  assert.deepEqual(t.header, [[{ text: 'a' }], [{ text: 'b' }]])
  assert.deepEqual(t.rows, [
    [[{ text: '1' }], [{ text: '2', bold: true }]],
    [[{ text: '3' }], [{ text: '4' }]],
  ])
})

test('table: a bad delimiter row degrades to a paragraph, content intact', () => {
  const blocks = parseMarkdown('| a | b |\n| --- |')
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'paragraph')
  assert.equal(blocks[0].runs[0].text, '| a | b |\n| --- |')

  const noPipes = parseMarkdown('| a | b |\nnot a delimiter')
  assert.equal(noPipes.length, 1)
  assert.equal(noPipes[0].type, 'paragraph')
  assert.equal(noPipes[0].runs[0].text, '| a | b |\nnot a delimiter')
})

test('hr: three or more -, * or _ on their own line', () => {
  assert.deepEqual(parseMarkdown('---\n***\n_ _ _\nafter'), [
    { type: 'hr' },
    { type: 'hr' },
    { type: 'hr' },
    { type: 'paragraph', runs: [{ text: 'after' }] },
  ])
})

test('empty and non-string input return [] and never throw', () => {
  for (const v of ['', null, undefined, 42, {}, [], true]) {
    assert.deepEqual(parseMarkdown(v), [])
    assert.deepEqual(parseInline(v), [])
  }
  assert.deepEqual(parseMarkdown('   \n\n  '), [])
})

test('whole document: mixed blocks come out in order', () => {
  const doc = [
    '# Title',
    '',
    'Intro with **bold**.',
    '',
    '> quoted',
    '',
    '```sh',
    'echo hi',
    '```',
    '',
    '- one',
    '- two',
    '',
    '| k | v |',
    '| --- | --- |',
    '| a | b |',
    '',
    '---',
  ].join('\n')
  assert.deepEqual(parseMarkdown(doc).map((b) => b.type), [
    'heading', 'paragraph', 'quote', 'code', 'list', 'table', 'hr',
  ])
})

test('CRLF input parses the same as LF', () => {
  assert.deepEqual(parseMarkdown('# a\r\n\r\nbody\r\n'), parseMarkdown('# a\n\nbody\n'))
})

test('every block carries its raw source and exact offsets', () => {
  const text = '# 标题\n\n第一段\n续行\n\n```js\nconst a = 1\n```\n\n- 一\n- 二\n'
  const blocks = parseWithSource(text)
  assert.deepEqual(blocks.map((b) => b.type), ['heading', 'paragraph', 'code', 'list'])
  for (const block of blocks) {
    assert.equal(typeof block.raw, 'string', `${block.type}: raw`)
    assert.equal(text.slice(block.start, block.end), block.raw, `${block.type}: offsets must slice back to raw`)
  }
  assert.equal(blocks[0].raw, '# 标题')
  assert.equal(blocks[1].raw, '第一段\n续行')
  assert.equal(blocks[2].raw, '```js\nconst a = 1\n```')
})

test('offsets stay correct after a CRLF document is normalised', () => {
  const text = '# 一\r\n\r\n二\r\n'
  const blocks = parseWithSource(text)
  assert.equal(blocks.length, 2)
  assert.equal(blocks[1].raw, '二')
  assert.equal(text.replace(/\r\n?/g, '\n').slice(blocks[1].start, blocks[1].end), '二')
})
