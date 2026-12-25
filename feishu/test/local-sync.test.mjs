/**
 * Offline tests for the local mirror: safe filenames, the due-check, incremental sync, and the
 * read-back used to embed note text into the viewer.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { relativeNotePath, safeName } from '../src/local-notes.js'
import { isSyncDue, listAllDocuments, mirrorStats, readLocalBodies, readSyncState, syncLocalNotes } from '../src/local-sync.js'

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-mirror-'))
  try { await run(home) } finally { await rm(home, { recursive: true, force: true }) }
}

/** Fake api over a folder tree, with content keyed by doc id. */
function makeApi(tree, contents) {
  const calls = { read: [] }
  return {
    calls,
    async listFiles({ folderToken }) {
      return { files: (tree[folderToken || ''] ?? []).map((file) => ({ ...file })) }
    },
    async readDoc({ id }) {
      calls.read.push(id)
      return { content: contents[id] ?? '' }
    },
  }
}

test('safeName: strips the characters Windows refuses and trims trailing dots', () => {
  assert.equal(safeName('A/B:C*D?E"F<G>H|I'), 'A_B_C_D_E_F_G_H_I')
  assert.equal(safeName('  名字  '), '名字')
  assert.equal(safeName('结尾有点...'), '结尾有点')
  assert.equal(safeName(''), '未命名')
  assert.ok(safeName('长'.repeat(200)).length <= 80)
})

test('relativeNotePath: 领域/分类/标题.md, forward slashes only', () => {
  assert.equal(relativeNotePath(['技术', '嵌入式MCU'], 'DMA 笔记'), '技术/嵌入式MCU/DMA 笔记.md')
  assert.equal(relativeNotePath([], '根目录笔记'), '根目录笔记.md')
})

test('isSyncDue: default 10 minutes, 0 means manual only', () => {
  const now = 10 * 60 * 60 * 1000
  assert.equal(isSyncDue({ lastAt: 0, minutes: 10, now }), true, '从没同步过就该同步')
  assert.equal(isSyncDue({ lastAt: now, minutes: 10, now: now + 60_000 }), false)
  assert.equal(isSyncDue({ lastAt: now, minutes: 10, now: now + 11 * 60_000 }), true)
  assert.equal(isSyncDue({ lastAt: now, minutes: 0, now: now + 999 * 60_000 }), false, '0 = 只手动')
  assert.equal(isSyncDue({ lastAt: now, minutes: 10, now, force: true }), true)
})

const makeTree = () => ({
  '': [{ token: 'f-tech', name: '技术', type: 'folder' }],
  'f-tech': [{ token: 'f-mcu', name: '嵌入式MCU', type: 'folder' }],
  'f-mcu': [
    { token: 'd1', name: 'DMA 笔记', type: 'docx', updatedAt: 100 },
    { token: 'd2', name: '中断 笔记', type: 'docx', updatedAt: 100 },
  ],
})

test('listAllDocuments: walks the tree and records the notebook path', async () => {
  const api = makeApi(makeTree(), { d1: 'a', d2: 'b' })
  const docs = await listAllDocuments({ api })
  assert.deepEqual(docs.map((doc) => doc.title).sort(), ['DMA 笔记', '中断 笔记'])
  assert.equal(docs[0].notebookPath, '技术 / 嵌入式MCU')
})

test('syncLocalNotes: writes files, then only re-reads what changed', () =>
  withHome(async (home) => {
    const tree = makeTree()
    const api = makeApi(tree, { d1: '第一版', d2: '第二篇' })
    const first = await syncLocalNotes({ api, dshHome: home, now: 1000 })
    assert.equal(first.fetched, 2)
    assert.equal(api.calls.read.length, 2)

    const file = path.join(home, 'feishu', 'notes', '技术', '嵌入式MCU', 'DMA 笔记.md')
    assert.match(await readFile(file, 'utf8'), /第一版/)

    const second = await syncLocalNotes({ api, dshHome: home, now: 2000 })
    assert.equal(second.fetched, 0, '没变化就不重拉')
    assert.equal(api.calls.read.length, 2, '没有多余的 read 请求')

    tree['f-mcu'][0].updatedAt = 200
    const third = await syncLocalNotes({ api, dshHome: home, now: 3000 })
    assert.equal(third.fetched, 1, '更新时间变了才重拉')
    assert.deepEqual(api.calls.read.slice(2), ['d1'])
  }))

test('syncLocalNotes: a document deleted in the cloud disappears locally', () =>
  withHome(async (home) => {
    const tree = makeTree()
    const api = makeApi(tree, { d1: 'a', d2: 'b' })
    await syncLocalNotes({ api, dshHome: home })
    const gone = path.join(home, 'feishu', 'notes', '技术', '嵌入式MCU', '中断 笔记.md')
    assert.match(await readFile(gone, 'utf8'), /b/)

    delete tree['f-mcu'][1]
    const result = await syncLocalNotes({ api, dshHome: home, now: 5000 })
    assert.equal(result.removed, 1)
    await assert.rejects(readFile(gone, 'utf8'), '本地副本也要删掉')
  }))

test('readLocalBodies / mirrorStats: give the viewer text and honest counts', () =>
  withHome(async (home) => {
    const api = makeApi(makeTree(), { d1: '正文一', d2: '正文二' })
    await syncLocalNotes({ api, dshHome: home })
    const bodies = await readLocalBodies(home)
    assert.equal(bodies.get('技术/嵌入式MCU/DMA 笔记.md'), '正文一\n', '注释头已经剥掉')
    const stats = await mirrorStats(home)
    assert.equal(stats.files, 2)
    assert.ok(stats.bytes > 0)
    const state = await readSyncState(home)
    assert.ok(state.lastAt > 0)
    assert.equal(Object.keys(state.docs).length, 2)
  }))
