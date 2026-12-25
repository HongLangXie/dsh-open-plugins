/**
 * Offline tests for the local HTML view: real links, escaping, counts and the filter markup.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { docUrl, renderIndexHtml } from '../src/index-html.js'
import { noteEntry, notebookEntry } from '../src/index-store.js'

const index = {
  generatedAt: 1700000000000,
  dirty: false,
  domain: 'hcnz1i41z0ov.feishu.cn',
  notebooks: [
    notebookEntry({ token: 'f-work', name: '工作' }),
    notebookEntry({ token: 'f-issue', name: '项目问题', parentToken: 'f-work', parentPath: '工作' }),
  ],
  notes: [
    noteEntry({ token: 'n1', title: '周报 <2026>', notebookToken: 'f-work', notebookPath: '工作' }),
    noteEntry({ token: 'n2', title: '问题记录', notebookToken: 'f-issue', notebookPath: '工作 / 项目问题' }),
  ],
}

test('docUrl: builds the Feishu URL from the tenant domain, or nothing without one', () => {
  assert.equal(docUrl('hcnz1i41z0ov.feishu.cn', 'abc'), 'https://hcnz1i41z0ov.feishu.cn/docx/abc')
  assert.equal(docUrl('https://x.feishu.cn/', 'abc'), 'https://x.feishu.cn/docx/abc', '已带协议/斜杠也要规整')
  assert.equal(docUrl('', 'abc'), '', '没有域名就不编链接')
  assert.equal(docUrl('x.feishu.cn', ''), '', '没有 token 也不编链接')
})

test('renderIndexHtml: local viewer with tree, local .md links and embedded text', () => {
  const bodies = new Map([['工作/周报 _2026_.md', '正文内容']])
  const html = renderIndexHtml({ ...index, bodies })
  assert.match(html, /<title>飞书笔记索引<\/title>/)
  assert.match(html, /2 个笔记本 · 2 篇/, '统计行')
  assert.match(html, /href="\.\.\/notes\/工作\/周报 _2026_\.md"/, '本地 .md 直达（文件名已净化）')
  assert.match(html, /周报 &lt;2026&gt;/, '标题必须转义')
  assert.ok(!html.includes('<2026>'), '原始尖括号不该出现')
  assert.match(html, /<details open>/, '树默认展开')
  assert.match(html, /项目问题/, '子笔记本要出现')
  assert.match(html, /本级 1 · 共 2/, '父级标出本级与含子级')
  assert.match(html, /id="q" type="search"/, '带页内过滤框')
  assert.match(html, /data-text=/, '过滤依赖 data-text')
  assert.match(html, /prefers-color-scheme: dark/, '日夜两套配色都写进页面')
  assert.match(html, /正文内容/, '正文内嵌，点开即读，不联网')
  assert.match(html, /<main id="pane">/, '右侧阅读区')
})

test('renderIndexHtml: without a domain the本地 reading still works, no fake cloud links', () => {
  const html = renderIndexHtml({ ...index, domain: '' })
  assert.ok(!html.includes('hcnz1i41z0ov'), '没域名就不该出现假域名')
  assert.match(html, /href="\.\.\/notes\/工作\/项目问题\/问题记录\.md"/, '本地文件链接照旧')
  assert.match(html, /（本地没有正文）|left join/, '没有正文时提示去看云端')
})

test('renderIndexHtml: empty index explains itself instead of crashing', () => {
  const html = renderIndexHtml({ generatedAt: 0, domain: '', notebooks: [], notes: [] })
  assert.match(html, /还没有笔记本/)
  assert.match(html, /还没有笔记/)
})
