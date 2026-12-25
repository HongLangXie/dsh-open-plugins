/**
 * Offline tests for the note layer (`src/notes.js`): one document per period, append-only,
 * and "a lost index must not duplicate the document".
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { appendNote, entryText, periodOf, titleOf } from '../src/notes.js'

const WHEN = new Date(2026, 10, 2, 9, 5, 0) // local 2026-11-02 09:05

function makeApi({ searchHits = [], docId = 'docx-new' } = {}) {
  const calls = { search: [], create: [], append: [] }
  return {
    calls,
    async search(args) {
      calls.search.push(args)
      return searchHits
    },
    async createDoc(args) {
      calls.create.push(args)
      return { documentId: docId, title: args?.title ?? '', url: '' }
    },
    async appendText(args) {
      calls.append.push(args)
      return { documentId: args?.id, blockId: args?.id }
    },
  }
}

test('periodOf / titleOf: work is monthly, daily is per day', () => {
  assert.equal(periodOf('work', WHEN), '2026-11')
  assert.equal(periodOf('daily', WHEN), '2026-11-02')
  assert.equal(titleOf('work', '2026-11'), '2026-11 工作日志')
  assert.equal(titleOf('daily', '2026-11-02'), '2026-11-02 日常')
})

test('entryText prefixes a local HH:MM stamp and keeps the Markdown verbatim', () => {
  assert.equal(entryText('- **做完了** `x`', WHEN), '【09:05】- **做完了** `x`')
})

test('first call creates the period document and appends one entry', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-notes-'))
  try {
    const api = makeApi()
    const out = await appendNote({ api, dshHome: home, kind: 'work', text: '第一条', now: WHEN })
    assert.equal(out.created, true)
    assert.equal(out.documentId, 'docx-new')
    assert.equal(out.title, '2026-11 工作日志')
    assert.deepEqual(api.calls.create, [{ title: '2026-11 工作日志' }])
    assert.equal(api.calls.append.length, 1)
    assert.equal(api.calls.append[0].text, '【09:05】第一条')
    const index = JSON.parse(await readFile(path.join(home, 'feishu', 'notes.json'), 'utf8'))
    assert.deepEqual(index, { 'work:2026-11': 'docx-new' })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('second call in the same period appends to the SAME document (no second create)', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-notes-'))
  try {
    const api = makeApi()
    await appendNote({ api, dshHome: home, kind: 'work', text: '第一条', now: WHEN })
    const searchedAfterFirst = api.calls.search.length
    const again = await appendNote({ api, dshHome: home, kind: 'work', text: '第二条', now: WHEN })
    assert.equal(again.created, false)
    assert.equal(api.calls.create.length, 1, 'only one document per period')
    assert.equal(api.calls.append.length, 2)
    assert.equal(api.calls.append[1].id, 'docx-new')
    assert.equal(api.calls.search.length, searchedAfterFirst, 'the index hit must not search again')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('work and daily live in different documents', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-notes-'))
  try {
    let n = 0
    const api = {
      calls: { create: [] },
      async search() { return [] },
      async createDoc(args) { api.calls.create.push(args); n += 1; return { documentId: `doc-${n}` } },
      async appendText() { return {} },
    }
    const work = await appendNote({ api, dshHome: home, kind: 'work', text: 'w', now: WHEN })
    const daily = await appendNote({ api, dshHome: home, kind: 'daily', text: 'd', now: WHEN })
    assert.equal(work.title, '2026-11 工作日志')
    assert.equal(daily.title, '2026-11-02 日常')
    assert.notEqual(work.documentId, daily.documentId)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a lost index re-uses the document found by EXACT title instead of creating a duplicate', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-notes-'))
  try {
    const api = makeApi({ searchHits: [{ id: 'docx-old', title: '2026-11 工作日志' }] })
    const out = await appendNote({ api, dshHome: home, kind: 'work', text: '接上旧的', now: WHEN })
    assert.equal(out.created, false)
    assert.equal(out.documentId, 'docx-old')
    assert.equal(api.calls.create.length, 0)
    assert.equal(api.calls.append[0].id, 'docx-old')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a near-miss title does not hijack the period: it creates a new document', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-notes-'))
  try {
    const api = makeApi({ searchHits: [{ id: 'docx-other', title: '2026-11 工作日志（旧）' }] })
    const out = await appendNote({ api, dshHome: home, kind: 'work', text: 'x', now: WHEN })
    assert.equal(out.created, true)
    assert.equal(out.documentId, 'docx-new')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('empty text and a missing api are rejected before anything is written', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-notes-'))
  try {
    const api = makeApi()
    await assert.rejects(() => appendNote({ api, dshHome: home, text: '   ' }), (e) => e.code === 'text-required')
    await assert.rejects(() => appendNote({ dshHome: home, text: 'x' }), (e) => e.code === 'api-required')
    assert.equal(api.calls.create.length, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
