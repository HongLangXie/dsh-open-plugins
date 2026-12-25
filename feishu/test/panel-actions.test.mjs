/**
 * Offline tests for the daily-use panel actions: create a notebook, rename, move, local search.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createPanelActions } from '../src/panel-actions.js'

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-actions-'))
  try { await run(home) } finally { await rm(home, { recursive: true, force: true }) }
}

/** Fake api that records what the panel asked for. */
function makeApi() {
  const calls = { createFolder: [], renameFile: [], moveFile: [] }
  return {
    calls,
    async createFolder(args) { calls.createFolder.push(args); return { token: 'fld-new' } },
    async renameFile(args) { calls.renameFile.push(args); return { token: args.token, name: args.name } },
    async moveFile(args) { calls.moveFile.push(args); return {} },
  }
}

test('createFolder: trims the name, forwards the current folder, marks the index dirty', () =>
  withHome(async (home) => {
    const api = makeApi()
    const actions = createPanelActions({ getApi: async () => api, dshHome: home })
    const made = await actions.createFolder('  项目问题  ', 'fld-parent')
    assert.equal(made.name, '项目问题')
    assert.deepEqual(api.calls.createFolder[0], { name: '项目问题', folderToken: 'fld-parent' })
    await assert.rejects(() => actions.createFolder('   ', ''), /需要/)
    const state = await import('node:fs/promises').then((fs) => fs.readFile(path.join(home, 'feishu', 'index', 'feishu-index.json'), 'utf8'))
    assert.match(state, /"dirty": true/, '写完要把索引标脏')
  }))

test('renameDoc / moveDoc: forward docType and validate their ids', () =>
  withHome(async (home) => {
    const api = makeApi()
    const actions = createPanelActions({ getApi: async () => api, dshHome: home })
    await actions.renameDoc('d1', ' 新名字 ', 'docx')
    assert.deepEqual(api.calls.renameFile[0], { token: 'd1', name: '新名字', docType: 'docx' })
    await actions.moveDoc('d1', 'fld-target', 'docx')
    assert.deepEqual(api.calls.moveFile[0], { token: 'd1', folderToken: 'fld-target', docType: 'docx' })
    await assert.rejects(() => actions.renameDoc('', 'x'), /需要文档 id/)
    await assert.rejects(() => actions.moveDoc('d1', ''), /需要.*目标笔记本/)
  }))

test('localSearch: finds title hits and body hits in the local mirror, offline', () =>
  withHome(async (home) => {
    const dir = path.join(home, 'feishu', 'notes', '飞书笔记', '技术')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'DMA 笔记.md'), '中断优先级与 DMA 的关系', 'utf8')
    await writeFile(path.join(dir, '无关.md'), '这里没有关键词', 'utf8')

    const actions = createPanelActions({ getApi: async () => makeApi(), dshHome: home })
    const byBody = await actions.localSearch('DMA')
    assert.equal(byBody.items.length, 1)
    assert.equal(byBody.items[0].title, 'DMA 笔记')
    assert.match(byBody.items[0].snippet, /DMA/)

    const byTitle = await actions.localSearch('无关')
    assert.equal(byTitle.items[0].score, 2, '标题命中排在正文命中之前')

    const none = await actions.localSearch('不存在的词')
    assert.equal(none.items.length, 0)
    const empty = await actions.localSearch('   ')
    assert.deepEqual(empty.items, [])
  }))
