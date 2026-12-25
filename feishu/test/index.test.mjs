/**
 * Offline tests for the note index: keyword extraction, lookup scoring, atomic write, staleness,
 * and the bounded folder walk.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  emptyIndex, indexDocPath, indexRulesPath, indexDir, keywordsOf, markIndexDirty, noteEntry,
  notebookEntry, readIndex, renderIndexDoc, renderRulesDoc, writeIndex,
} from '../src/index-store.js'
import { buildIndex, needsRebuild, DEFAULT_STALE_MS } from '../src/index-build.js'
import { qualityIssues, queryIndex, topicIndex, updatedMsOf } from '../src/index-query.js'

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-index-'))
  try {
    await run(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

const note = (title, extra = {}) => noteEntry({ token: `t-${title}`, title, ...extra })

test('keywordsOf: latin tokens lowercased, CJK split into bigrams, deduped', () => {
  assert.deepEqual(keywordsOf('Bluetooth Debug 2026'), ['bluetooth', 'debug', '2026'])
  const cjk = keywordsOf('蓝牙调试记录')
  assert.ok(cjk.includes('蓝牙') && cjk.includes('调试') && cjk.includes('记录'))
  assert.equal(new Set(cjk).size, cjk.length, 'no duplicates')
  assert.deepEqual(keywordsOf(''), [])
})

test('queryIndex: exact > prefix > substring > keyword > notebook, and says why', () => {
  const index = {
    notes: [
      note('周报', { notebookPath: '工作' }),
      note('周报 2026-11', { notebookPath: '工作' }),
      note('月度周报汇总', { notebookPath: '工作' }),
      note('蓝牙记录', { notebookPath: '技术' }),
      note('杂项', { notebookPath: '工作 / 周报归档' }),
    ],
  }
  const hits = queryIndex(index, '周报')
  assert.equal(hits[0].title, '周报')
  assert.equal(hits[0].why, 'exact-title')
  assert.equal(hits[1].why, 'title-prefix')
  assert.ok(hits.some((hit) => hit.why === 'title-substring'))
  assert.ok(hits.some((hit) => hit.why === 'notebook'), '笔记本路径命中也要算')
  assert.equal(queryIndex(index, '').length, 0)
  assert.ok(queryIndex(index, '周报', { limit: 2 }).length <= 2)
})

test('queryIndex: a multi-token query matches across separators (keyword rule)', () => {
  const index = { notes: [note('蓝牙_BLE 调试记录', { notebookPath: '技术' })] }
  const spaced = queryIndex(index, '蓝牙 调试')
  assert.equal(spaced.length, 1)
  assert.equal(spaced[0].why, 'keyword')
  const plain = queryIndex(index, '调试')
  assert.equal(plain[0].why, 'title-substring', '单词查询仍走子串')
})

test('writeIndex/readIndex: atomic round-trip, and a corrupt file reads as empty', () =>
  withHome(async (home) => {
    const data = { root: '', notebooks: [notebookEntry({ token: 'f1', name: '工作' })], notes: [note('周报')], generatedAt: 123, dirty: false }
    await writeIndex(home, data)
    const back = await readIndex(home)
    assert.equal(back.generatedAt, 123)
    assert.equal(back.dirty, false)
    assert.equal(back.notes[0].title, '周报')
    assert.equal(back.notebooks[0].path, '工作')

    await markIndexDirty(home)
    assert.equal((await readIndex(home)).dirty, true, '写入后要标脏，让下次定位重建')

    const fs = await import('node:fs/promises')
    await fs.writeFile(path.join(indexDir(home), 'feishu-index.json'), '{oops', 'utf8')
    assert.deepEqual(await readIndex(home), emptyIndex())
  }))

test('renderIndexDoc / renderRulesDoc: carry the counts, the usage steps and the rules', async () => {
  const index = { generatedAt: 1700000000000, dirty: false, notebooks: [notebookEntry({ token: 'f', name: '工作' })], notes: [note('周报', { notebookPath: '工作', notebookToken: 'f' })] }
  const doc = renderIndexDoc(index)
  assert.match(doc, /飞书笔记索引/)
  assert.match(doc, /笔记本 1 个 · 笔记 1 篇/)
  assert.match(doc, /feishu_locate/)
  assert.match(doc, /## 一、索引约定（与飞书层级一致）/)
  assert.match(doc, /## 二、目录结构/)
  assert.match(doc, /## 三、各层明细/)
  assert.match(doc, /## 四、最近变动/)
  assert.match(doc, /## 五、主题/)
  assert.match(doc, /## 二、目录结构/)
  assert.match(doc, /工作\/  \(1 篇\)/)
  assert.match(doc, /└── 周报/)
  assert.match(doc, /### 工作\/（本级 1 篇）/)
  const rules = renderRulesDoc()
  assert.match(rules, /## 一、命名与层级/)
  assert.match(rules, /## 三、写入约定/)
  assert.match(rules, /账号密码不写进笔记/)
  await withHome(async (home) => {
    assert.match(indexDocPath(home), /INDEX\.md$/)
    assert.match(indexRulesPath(home), /RULES\.md$/)
  })
})

test('needsRebuild: dirty, never-built and older-than-30min all rebuild', () => {
  const now = 10 * 60 * 60 * 1000
  assert.equal(needsRebuild(emptyIndex(), { now }), true)
  assert.equal(needsRebuild({ dirty: true, notes: [], generatedAt: now }, { now }), true)
  assert.equal(needsRebuild({ dirty: false, notes: [], generatedAt: now - 1000 }, { now }), false)
  assert.equal(needsRebuild({ dirty: false, notes: [], generatedAt: now - DEFAULT_STALE_MS - 1 }, { now }), true)
})

/** Fake api over an explicit folder tree: `{ token: [children] }`, a child is `{token, name, type}`. */
function makeApi(tree) {
  const calls = []
  return {
    calls,
    async listFiles({ folderToken }) {
      calls.push(folderToken || '')
      const files = tree[folderToken || ''] ?? []
      return { files: files.map((file) => ({ ...file })) }
    },
  }
}

test('buildIndex: walks nested folders, records paths, and never lists the same folder twice', async () => {
  const api = makeApi({
    '': [{ token: 'f-work', name: '工作', type: 'folder' }, { token: 'n-root', name: '根笔记', type: 'docx' }],
    'f-work': [{ token: 'f-2026', name: '2026', type: 'folder' }, { token: 'n-week', name: '周报', type: 'docx' }],
    'f-2026': [{ token: 'n-deep', name: '年度总结', type: 'docx' }, { token: 'f-work', name: '工作', type: 'folder' }],
  })
  const index = await buildIndex({ api, rootToken: '', now: 42 })
  assert.equal(index.generatedAt, 42)
  assert.equal(index.dirty, false)
  assert.deepEqual(index.notebooks.map((item) => item.path).sort(), ['工作', '工作 / 2026'])
  assert.deepEqual(index.notes.map((item) => item.title).sort(), ['周报', '年度总结', '根笔记'])
  const deep = index.notes.find((item) => item.title === '年度总结')
  assert.equal(deep.notebookPath, '工作 / 2026')
  assert.equal(api.calls.length, 3, '每个文件夹只请求一次（回环不会重复）')
  assert.equal(index.truncated, false)
})

test('buildIndex: honours maxNotes / maxDepth and reports truncation', async () => {
  const wide = { '': [] }
  for (let i = 0; i < 10; i += 1) wide[''].push({ token: `n${i}`, name: `笔记${i}`, type: 'docx' })
  const capped = await buildIndex({ api: makeApi(wide), maxNotes: 3 })
  assert.equal(capped.notes.length, 3)
  assert.equal(capped.truncated, true, '撞到上限必须如实标记')

  const nested = makeApi({
    '': [{ token: 'a', name: 'A', type: 'folder' }],
    a: [{ token: 'b', name: 'B', type: 'folder' }],
    b: [{ token: 'c', name: 'C', type: 'folder' }, { token: 'deep', name: '深层笔记', type: 'docx' }],
  })
  const shallow = await buildIndex({ api: nested, maxDepth: 1 })
  assert.deepEqual(shallow.notebooks.map((item) => item.path).sort(), ['A', 'A / B'])
  assert.equal(shallow.notes.length, 0, '深度之外的笔记不扫（但会标记不完整由调用方判断）')
})

test('buildIndex: one unreadable folder does not kill the walk', async () => {
  const api = {
    async listFiles({ folderToken }) {
      if (folderToken === 'broken') throw new Error('boom')
      return { files: [{ token: 'broken', name: '坏掉的', type: 'folder' }, { token: 'ok', name: '好笔记', type: 'docx' }] }
    },
  }
  const index = await buildIndex({ api })
  assert.equal(index.notes.length, 1)
  assert.equal(index.notes[0].title, '好笔记')
})

test('queryIndex: facets narrow by notebook and by age, and say why', () => {
  const now = new Date(2026, 10, 6, 12, 0).getTime()
  const fresh = noteEntry({ token: 'a', title: '蓝牙调试', notebookPath: '技术', updatedAt: new Date(now - 2 * 86400000).toISOString() })
  const old = noteEntry({ token: 'b', title: '旧蓝牙记录', notebookPath: '技术', updatedAt: new Date(now - 90 * 86400000).toISOString() })
  const other = noteEntry({ token: 'c', title: '蓝牙采购', notebookPath: '工作', updatedAt: new Date(now - 86400000).toISOString() })
  const index = { notes: [fresh, old, other] }

  assert.deepEqual(queryIndex(index, '蓝牙').map((hit) => hit.id).sort(), ['a', 'b', 'c'])
  assert.deepEqual(queryIndex(index, '', { notebook: '工作' }).map((hit) => hit.id), ['c'], '只给 facet 也能查')
  assert.deepEqual(queryIndex(index, '蓝牙', { sinceDays: 7, now }).map((hit) => hit.id).sort(), ['a', 'c'])
  assert.deepEqual(queryIndex(index, '蓝牙', { notebook: '技术', sinceDays: 7, now }).map((hit) => hit.id), ['a'], '两个 facet 取交集')
  assert.equal(queryIndex(index, '', { sinceDays: 7, now })[0].why, 'facet-only')
  assert.deepEqual(queryIndex(index, '', {}), [], '什么都不给就不猜')
  assert.equal(updatedMsOf({ updatedAt: '2026-11-06T02:00:00Z' }) > 0, true)
  assert.equal(updatedMsOf({ updatedAt: 1700000000 }), 1700000000000, '秒级时间戳要换算')
  assert.equal(updatedMsOf({}), null)
})

test('topicIndex / qualityIssues: reverse topics and the three cleanup signals', () => {
  const index = { notes: [
    noteEntry({ token: 'a', title: '蓝牙调试 记录' }),
    noteEntry({ token: 'b', title: '蓝牙 配对 记录' }),
    noteEntry({ token: 'c', title: '' }),
    noteEntry({ token: 'd', title: '同名' }),
    noteEntry({ token: 'e', title: '同名' }),
  ] }
  const topics = topicIndex(index)
  assert.ok(topics.some((entry) => entry.word === '蓝牙' && entry.count === 2))
  assert.equal(topicIndex(index, { minNotes: 3 }).length, 0, '只出现一次的词不进主题表')
  const issues = qualityIssues(index)
  assert.equal(issues.duplicates.length, 1)
  assert.deepEqual(issues.duplicates[0].ids.sort(), ['d', 'e'])
  assert.equal(issues.untitled.length, 1)
})

test('renderIndexDoc: nested notebooks are drawn level by level, each level described alone', async () => {
  const { notebookTree } = await import('../src/index-docs.js')
  const parent = notebookEntry({ token: 'f-work', name: '工作' })
  const child = notebookEntry({ token: 'f-issue', name: '项目问题', parentToken: 'f-work', parentPath: '工作' })
  const grandchild = notebookEntry({ token: 'f-2026', name: '2026', parentToken: 'f-issue', parentPath: '工作 / 项目问题' })
  const index = {
    generatedAt: 1700000000000,
    dirty: false,
    notebooks: [parent, child, grandchild],
    notes: [
      noteEntry({ token: 'n1', title: '顶层笔记', notebookToken: 'f-work', notebookPath: '工作' }),
      noteEntry({ token: 'n2', title: '问题记录', notebookToken: 'f-issue', notebookPath: '工作 / 项目问题' }),
      noteEntry({ token: 'n3', title: '年度问题', notebookToken: 'f-2026', notebookPath: '工作 / 项目问题 / 2026' }),
    ],
  }
  const tree = notebookTree(index)
  assert.deepEqual(tree.children.get('').map((item) => item.name), ['工作'])
  assert.deepEqual(tree.children.get('f-work').map((item) => item.name), ['项目问题'])
  assert.deepEqual(tree.notesOf.get('f-issue').map((item) => item.title), ['问题记录'], '笔记只归到它真正所在的层')

  const doc = renderIndexDoc(index)
  assert.match(doc, /工作\/  \(本级 1 篇 \/ 含子级 3 篇\)/, '父级标出本级与含子级合计')
  assert.match(doc, /项目问题\/  \(本级 1 篇 \/ 含子级 2 篇\)/)
  assert.match(doc, /### 工作 \/ 项目问题\/（本级 1 篇 · 子笔记本 1 个）/, '每层只写本级有什么')
  assert.match(doc, /- 子笔记本：2026/)
  assert.match(doc, /- 问题记录 · /)
  const at = doc.indexOf('### 工作 / 项目问题 / 2026/')
  const next = doc.indexOf('\n## ', at)
  const deep = doc.slice(at, next > 0 ? next : undefined)
  assert.match(deep, /- 年度问题 · /, '最深那层有自己的笔记')
  assert.ok(!deep.includes('顶层笔记') && !deep.includes('- 问题记录 · '), '子层不该抄祖先层的笔记')
})
