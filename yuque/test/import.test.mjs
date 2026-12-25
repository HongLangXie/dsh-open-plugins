/**
 * `yuque_import_dir`: the bounded batch import, exercised through the same
 * `registerTools` path the host uses, with a fake fetch and a real export tree
 * on disk.
 *
 * Pinned here: a dry run makes **zero** requests; `apply: true` uploads in
 * notebook/relPath order; the ledger makes a second run free; one 422 does not
 * stop the batch; `limit` really bounds a call; and the ledger is written
 * atomically (`tmp` + `rename`, so no `.tmp` survives).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { registerTools } from '../src/tools.js'
import { importDirOf, ledgerFileOf, sha1Of } from '../src/tools-import.js'
import {
  FAKE_TOKEN, assertLossless, callTool, cordisLikeCtx, fakeCredentials, fakeFetch, jsonResponse,
  makeHome, routeOf, seedToken, settingsFixture, toolRegistry,
} from './helpers.mjs'

const NAMESPACE = 'alice/mynotes'

/** index.json order: two notebooks, deliberately unsorted inside a group. */
const INDEX_NOTES = [
  { relPath: '技术总结/b.md', title: 'B 笔记', notebookPath: '技术总结' },
  { relPath: '工作/d.md', title: 'D 笔记', notebookPath: '工作' },
  { relPath: '技术总结/a.md', title: 'A 笔记', notebookPath: '技术总结' },
  { relPath: '工作/c.md', title: 'C 笔记', notebookPath: '工作' },
  { relPath: '职业规划/e.md', title: 'E 笔记', notebookPath: '职业规划' },
]

const bodyFor = (title) => `# ${title}\n\n正文内容正文内容\n`

/** A throwaway export tree: `index.json` + one `.md` per note. */
async function makeExportTree(notes) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-yuque-export-'))
  for (const note of notes) {
    const abs = path.join(root, ...note.relPath.split('/'))
    await mkdir(path.dirname(abs), { recursive: true })
    await writeFile(abs, bodyFor(note.title), 'utf8')
  }
  const payload = { notes: notes.map((note) => ({ ...note, chars: bodyFor(note.title).length })) }
  await writeFile(path.join(root, 'index.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return root
}

/**
 * Fake fetch router for `POST /repos/:namespace/docs`. `created` keeps what was
 * actually sent, so tests can assert on order and titles (not on counters only).
 */
function createRouter({ failTitles = new Set() } = {}) {
  const created = []
  let nextId = 1000
  const handler = (url, init) => {
    const { path: route } = routeOf({ url })
    if (init?.method !== 'POST' || !/^\/repos\/[^/]+\/[^/]+\/docs$/.test(route)) {
      return jsonResponse(404, { status: 404, message: `no route for ${route}` })
    }
    const payload = JSON.parse(init.body)
    if (failTitles.has(payload.title)) return jsonResponse(422, { status: 422, message: '标题不合法' })
    const id = nextId
    nextId += 1
    created.push({ id, ...payload })
    return jsonResponse(200, { data: { id, slug: `slug-${id}`, title: payload.title, body: payload.body } })
  }
  return { handler, created }
}

/** The default fixture is `readOnly: true` on purpose: this tool must not care. */
async function setup({ router, settings = settingsFixture(), token = FAKE_TOKEN } = {}) {
  const dshHome = await makeHome(settings)
  const credentials = fakeCredentials()
  if (token) await seedToken(credentials, token)
  const registry = toolRegistry()
  const ctx = cordisLikeCtx({ tools: registry.service, credentials })
  const fetchImpl = fakeFetch(router?.handler ?? (() => jsonResponse(404, { status: 404, message: 'unrouted' })))
  registerTools(ctx, { fetchImpl, dshHome })
  return { dshHome, registry, fetchImpl }
}

const readLedgerFile = async (dshHome) => JSON.parse(await readFile(ledgerFileOf(dshHome, NAMESPACE), 'utf8'))

test('dryRun by default: scans and plans, and makes zero requests', async () => {
  const dir = await makeExportTree(INDEX_NOTES)
  const router = createRouter()
  const { registry, fetchImpl, dshHome } = await setup({ router })
  const value = await callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE })

  assert.equal(fetchImpl.count(), 0, 'dry run 一个请求都不许发')
  assert.deepEqual(
    {
      scanned: value.scanned, planned: value.planned, uploaded: value.uploaded,
      skipped: value.skipped, failed: value.failed, remaining: value.remaining,
    },
    { scanned: 5, planned: 5, uploaded: 0, skipped: 0, failed: 0, remaining: 5 },
  )
  assert.equal(value.ok, true)
  assert.equal(value.sample.length, 5)
  assert.deepEqual(value.sample.map((item) => item.id), [null, null, null, null, null])
  assertLossless(value)
  await assert.rejects(readdir(importDirOf(dshHome)), 'dry run 不该写台账')
})

test('apply: true uploads all five in notebook/relPath order and fills the ledger', async () => {
  const dir = await makeExportTree(INDEX_NOTES)
  const router = createRouter()
  const { registry, fetchImpl, dshHome } = await setup({ router })
  const value = await callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE, apply: true })

  assert.equal(fetchImpl.count(), 5)
  assert.equal(value.ok, true)
  assert.equal(value.uploaded, 5)
  assert.equal(value.failed, 0)
  assert.equal(value.remaining, 0)
  assert.equal(value.ledgerPath, ledgerFileOf(dshHome, NAMESPACE))
  assertLossless(value)
  // Group order = first appearance in index.json; relPath order inside a group.
  assert.deepEqual(router.created.map((item) => item.title), ['A 笔记', 'B 笔记', 'C 笔记', 'D 笔记', 'E 笔记'])
  assert.equal(router.created[0].body, bodyFor('A 笔记'))

  const ledger = await readLedgerFile(dshHome)
  assert.equal(ledger.version, 1)
  assert.equal(ledger.namespace, NAMESPACE)
  assert.equal(typeof ledger.startedAt, 'string')
  assert.equal(typeof ledger.updatedAt, 'string')
  assert.deepEqual(ledger.failures, [])
  assert.deepEqual(Object.keys(ledger.done).sort(), INDEX_NOTES.map((note) => sha1Of(note.relPath)).sort())
  const entry = ledger.done[sha1Of('技术总结/a.md')]
  assert.equal(entry.relPath, '技术总结/a.md')
  assert.equal(entry.id, 1000)
  assert.equal(entry.slug, 'slug-1000')
  assert.equal(entry.chars, bodyFor('A 笔记').length)
  assert.equal(typeof entry.at, 'string')
})

test('a second apply with resume makes zero requests (ledger hit)', async () => {
  const dir = await makeExportTree(INDEX_NOTES)
  const router = createRouter()
  const { registry, fetchImpl, dshHome } = await setup({ router })
  await callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE, apply: true })
  assert.equal(fetchImpl.count(), 5)

  const again = await callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE, apply: true })
  assert.equal(fetchImpl.count(), 5, 'resume 命中台账后不该再发请求')
  assert.equal(again.uploaded, 0)
  assert.equal(again.planned, 0)
  assert.equal(again.skipped, 5)
  assert.equal(again.remaining, 0)
  assert.deepEqual(await readLedgerFile(dshHome).then((ledger) => Object.keys(ledger.done).length), 5)
})

test('one 422 is recorded and the other four still upload', async () => {
  const dir = await makeExportTree(INDEX_NOTES)
  const router = createRouter({ failTitles: new Set(['C 笔记']) })
  const { registry, fetchImpl, dshHome } = await setup({ router })
  const value = await callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE, apply: true })

  assert.equal(fetchImpl.count(), 5, '失败一篇不许中断整批')
  assert.equal(value.ok, false)
  assert.equal(value.uploaded, 4)
  assert.equal(value.failed, 1)
  assert.equal(value.remaining, 1)
  assert.equal(value.sample.filter((item) => item.error !== null).length, 1)
  assertLossless(value)

  const ledger = await readLedgerFile(dshHome)
  assert.equal(Object.keys(ledger.done).length, 4)
  assert.equal(ledger.failures.length, 1)
  assert.equal(ledger.failures[0].relPath, '工作/c.md')
  assert.match(ledger.failures[0].error, /422/)
  assert.equal(typeof ledger.failures[0].at, 'string')
})

test('limit bounds a call and remaining counts down over batches', async () => {
  const dir = await makeExportTree(INDEX_NOTES)
  const router = createRouter()
  const { registry, fetchImpl } = await setup({ router })
  const call = (limit) => callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE, apply: true, limit })

  const first = await call(2)
  assert.equal(fetchImpl.count(), 2)
  assert.equal(first.planned, 2)
  assert.equal(first.uploaded, 2)
  assert.equal(first.remaining, 3)

  const second = await call(2)
  assert.equal(fetchImpl.count(), 4)
  assert.equal(second.uploaded, 2)
  assert.equal(second.remaining, 1)

  const third = await call(2)
  assert.equal(fetchImpl.count(), 5)
  assert.equal(third.planned, 1)
  assert.equal(third.uploaded, 1)
  assert.equal(third.remaining, 0)
})

test('no index.json: walks *.md, skips export bookkeeping files, no .tmp survives', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-yuque-walk-'))
  await mkdir(path.join(dir, '子目录'), { recursive: true })
  await writeFile(path.join(dir, '甲.md'), '# 甲\n', 'utf8')
  await writeFile(path.join(dir, '子目录', '乙.md'), '# 乙\n', 'utf8')
  await writeFile(path.join(dir, 'REPORT.txt'), 'report\n', 'utf8')
  await writeFile(path.join(dir, 'notes.txt'), 'not a note\n', 'utf8')
  const router = createRouter()
  const { registry, dshHome } = await setup({ router })

  const dry = await callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE })
  assert.equal(dry.scanned, 2, '只收 *.md，REPORT.txt / notes.txt 不算笔记')
  assert.deepEqual(dry.sample.map((item) => item.title), ['甲', '乙'], '没有 index 标题时用文件名')

  const value = await callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE, apply: true })
  assert.equal(value.uploaded, 2)
  const names = await readdir(importDirOf(dshHome))
  assert.equal(names.filter((name) => name.endsWith('.tmp')).length, 0, '原子写不许留 .tmp')
  assert.deepEqual(JSON.parse(await readFile(ledgerFileOf(dshHome, NAMESPACE), 'utf8')).failures, [])
})

test('titlePrefix is applied, and a note without an index title uses its filename', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-yuque-title-'))
  await mkdir(path.join(dir, '工作'), { recursive: true })
  await writeFile(path.join(dir, '工作', '无名.md'), '正文', 'utf8')
  await writeFile(path.join(dir, '工作', '有名.md'), '正文', 'utf8')
  const notes = [
    { relPath: '工作/无名.md', title: '', notebookPath: '工作', chars: 2 },
    { relPath: '工作/有名.md', title: '索引里的标题', notebookPath: '工作', chars: 2 },
  ]
  await writeFile(path.join(dir, 'index.json'), JSON.stringify({ notes }), 'utf8')
  const router = createRouter()
  const { registry } = await setup({ router })

  await callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE, apply: true, titlePrefix: '[迁移] ' })
  const titles = router.created.map((item) => item.title)
  assert.equal(titles.length, 2)
  assert.ok(titles.every((title) => title.startsWith('[迁移] ')))
  assert.deepEqual([...titles].sort(), ['[迁移] 无名', '[迁移] 索引里的标题'].sort())
})

test('an oversized note is skipped with a failure while the other still uploads', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-yuque-big-'))
  await writeFile(path.join(dir, 'big.md'), 'x'.repeat(200_001), 'utf8')
  await writeFile(path.join(dir, 'ok.md'), '# ok\n', 'utf8')
  const router = createRouter()
  const { registry, dshHome } = await setup({ router })

  const value = await callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE, apply: true })
  assert.equal(value.uploaded, 1)
  assert.equal(value.failed, 1)
  assert.equal(value.ok, false)
  assert.match(value.sample.find((item) => item.error !== null).error, /200000/)

  const ledger = await readLedgerFile(dshHome)
  assert.equal(ledger.failures.length, 1)
  assert.equal(ledger.failures[0].relPath, 'big.md')
})

test('refuses a missing dir, a relative path, and the youdao client data dir', async () => {
  const { registry, fetchImpl } = await setup({})
  const missing = path.join(tmpdir(), 'dsh-yuque-definitely-missing')
  await assert.rejects(
    callTool(registry, 'yuque_import_dir', { dir: missing, namespace: NAMESPACE }), /dir 不存在/,
  )
  await assert.rejects(
    callTool(registry, 'yuque_import_dir', { dir: '', namespace: NAMESPACE }), /dir 不能为空/,
  )
  await assert.rejects(
    callTool(registry, 'yuque_import_dir', { dir: 'relative-dir', namespace: NAMESPACE }), /绝对路径/,
  )
  // Point APPDATA at a throwaway root: never touch the real one.
  const fakeAppData = await mkdtemp(path.join(tmpdir(), 'dsh-yuque-appdata-'))
  const source = path.join(fakeAppData, 'ynote-desktop', 'notes')
  await mkdir(source, { recursive: true })
  const previous = process.env.APPDATA
  process.env.APPDATA = fakeAppData
  try {
    await assert.rejects(
      callTool(registry, 'yuque_import_dir', { dir: source, namespace: NAMESPACE }), /拒绝导入/,
    )
  } finally {
    if (previous === undefined) delete process.env.APPDATA
    else process.env.APPDATA = previous
  }
  assert.equal(fetchImpl.count(), 0, '参数校验失败不许发请求')
})

test('apply without a token refuses before any request; dryRun still works', async () => {
  const dir = await makeExportTree(INDEX_NOTES)
  const router = createRouter()
  const { registry, fetchImpl } = await setup({ router, token: '' })

  const dry = await callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE })
  assert.equal(dry.planned, 5)
  assert.equal(fetchImpl.count(), 0)

  await assert.rejects(
    callTool(registry, 'yuque_import_dir', { dir, namespace: NAMESPACE, apply: true }), /令牌/,
  )
  assert.equal(fetchImpl.count(), 0)
})

test('a bad namespace is refused with an actionable message', async () => {
  const dir = await makeExportTree(INDEX_NOTES)
  const { registry, fetchImpl } = await setup({ router: createRouter() })
  await assert.rejects(
    callTool(registry, 'yuque_import_dir', { dir, namespace: 'just-login' }), /namespace/,
  )
  await assert.rejects(
    callTool(registry, 'yuque_import_dir', { dir, namespace: '' }), /namespace/,
  )
  assert.equal(fetchImpl.count(), 0)
})
