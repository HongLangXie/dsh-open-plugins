/**
 * Offline tests for the migration executor: idempotent folders, skip-if-exists notes, bounded
 * batches, and a failure that stops the run instead of spinning.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createNotes, ensureFolders, segmentsOf, titlesIn } from '../src/import-plan.js'

/** Fake api that records calls and can be told to fail once. */
function makeApi({ failOnTitle = null } = {}) {
  const folders = []
  const docs = []
  let seq = 0
  return {
    folders,
    docs,
    async createFolder({ name, folderToken }) {
      seq += 1
      const token = `fld${seq}`
      folders.push({ token, name, folderToken: folderToken ?? '' })
      return { token }
    },
    async createDoc({ title, folderToken }) {
      if (failOnTitle && title === failOnTitle) throw new Error('boom')
      const documentId = `doc${docs.length + 1}`
      docs.push({ documentId, title, folderToken: folderToken ?? '' })
      return { documentId }
    },
    async appendText() { return {} },
    async listFiles({ folderToken }) {
      return { files: docs.filter((doc) => doc.folderToken === (folderToken ?? '')).map((doc) => ({ name: doc.title, token: doc.documentId, type: 'docx' })) }
    },
  }
}

const plan = {
  root: '飞书笔记',
  notes: [
    { boxPath: ['技术', '嵌入式MCU'], title: 'DMA 笔记', body: 'a' },
    { boxPath: ['技术', '嵌入式MCU'], title: '中断笔记', body: 'b' },
    { boxPath: ['工作', '笔试题'], title: '笔试题整理', body: 'c' },
  ],
}

test('segmentsOf: accepts an array or a " / " string, trims empties', () => {
  assert.deepEqual(segmentsOf({ boxPath: ['技术', ' MCU '] }), ['技术', 'MCU'])
  assert.deepEqual(segmentsOf({ boxPath: '技术 / MCU' }), ['技术', 'MCU'])
  assert.deepEqual(segmentsOf({}), [])
})

test('ensureFolders: creates root then each level once, reusing on the second run', async () => {
  const api = makeApi()
  const first = await ensureFolders({ api, plan, state: {} })
  assert.equal(first.created, 5, '飞书笔记 + 技术 + 技术/嵌入式MCU + 工作 + 工作/笔试题')
  assert.ok(first.tokens['飞书笔记'])
  assert.ok(first.tokens['技术 / 嵌入式MCU'])

  const second = await ensureFolders({ api, plan, state: { folderTokens: first.tokens } })
  assert.equal(second.created, 0, '第二次不再新建')
  assert.equal(second.reused, 5)
})

test('createNotes: bounded batches, skips existing titles, resumes from state', async () => {
  const api = makeApi()
  const state = { folderTokens: {}, done: [] }
  const folders = await ensureFolders({ api, plan, state })
  state.folderTokens = folders.tokens

  const batch = await createNotes({ api, plan, state, limit: 2 })
  assert.equal(batch.created, 2, 'limit 生效')
  assert.equal(batch.skipped, 0)
  state.done = batch.finished

  const rest = await createNotes({ api, plan, state, limit: 10 })
  assert.equal(rest.created, 1)
  assert.equal(rest.skipped, 2, '已完成的两篇被跳过')
  state.done = rest.finished

  const again = await createNotes({ api, plan, state, limit: 10 })
  assert.equal(again.created, 0, '重跑不重复建')
  assert.equal(again.skipped, 3)
  assert.equal(api.docs.length, 3)
})

test('createNotes: a failure is reported and stops the run (no silent loop)', async () => {
  const api = makeApi({ failOnTitle: '中断笔记' })
  const state = { folderTokens: {}, done: [] }
  const folders = await ensureFolders({ api, plan, state })
  state.folderTokens = folders.tokens
  const batch = await createNotes({ api, plan, state, limit: 10 })
  assert.equal(batch.created, 1, '失败前的那篇已经建成')
  assert.equal(batch.failed.length, 1)
  assert.match(batch.failed[0].error, /boom/)
})

test('titlesIn: unreadable folder reads as empty instead of throwing', async () => {
  const api = { async listFiles() { throw new Error('nope') } }
  assert.equal((await titlesIn({ api, folderToken: 'x' })).size, 0)
})
