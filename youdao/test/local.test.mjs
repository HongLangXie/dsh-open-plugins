/**
 * Local read-only mode tests.
 *
 * **No real Youdao data is read here.** Every database is a small fixture built
 * with `node:sqlite` in a temp directory: 5 notes (one trashed, one local file,
 * one empty body), a two-level folder tree, and the minimum schema the plugin
 * touches. The real client's FTS5 uses a private `simple` tokenizer, so the
 * fixture uses the default tokenizer - the plugin only ever does plain SELECTs,
 * and `MATCH` is not part of its read path.
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, copyFile, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { assertLossless, callTool, makeHarness, makeTempHome } from './helpers.mjs'
import { readSettingsFile } from '../src/settings.js'
import {
  isClientRunning, sqliteRequirementMessage, supportsLocalSqlite,
} from '../src/local-db.js'
import {
  buildNotebookTree, queryListNotes, snippetAround,
} from '../src/local-queries.js'
import { clampLocalMaxChars, composeLocalBody, detectBodyFormat } from '../src/local-md.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC_DIR = path.join(HERE, '..', 'src')

const USER_ID = `qq${'A'.repeat(32)}`
const ROOT_ID = 'ROOT-0001'
const BOOK_A = 'BOOK-A'
const BOOK_B = 'BOOK-B'
const BOOK_C_TRASH = 'BOOK-C-TRASH'
const NOTE_PRIMARY = 'NOTE-0001'
const NOTE_SECOND = 'NOTE-0002'
const NOTE_TRASH = 'NOTE-0003'
const NOTE_LOCAL = 'NOTE-0004'
const NOTE_EMPTY = 'NOTE-0005'

const BODIES = {
  [NOTE_PRIMARY]: '# Alpha 计划\n\n这是 keyword 第一段。',
  [NOTE_SECOND]: '纯文本第二段，含 keyword 二字。',
  [NOTE_TRASH]: '回收站里的 keyword。',
  [NOTE_LOCAL]: 'DB-OLD keyword',
  [NOTE_EMPTY]: '',
}
const FILE_BODY = `# 本地文件\n\n${'x'.repeat(3000)}\nkeyword from file\n`

const at = (iso) => Math.floor(Date.parse(iso) / 1000)
const TIMES = {
  [NOTE_PRIMARY]: at('2026-01-05T00:00:00Z'),
  [NOTE_SECOND]: at('2026-01-04T00:00:00Z'),
  [NOTE_TRASH]: at('2026-01-03T00:00:00Z'),
  [NOTE_LOCAL]: at('2026-01-06T00:00:00Z'),
  [NOTE_EMPTY]: at('2026-01-02T00:00:00Z'),
}

const MAIN_COLUMNS = 'fileId TEXT PRIMARY KEY, title TEXT, parentId TEXT, modifyTime INTEGER, '
  + 'del INTEGER, domain INTEGER, size INTEGER, summary TEXT, entryPath TEXT, '
  + 'encrypted INTEGER, dir INTEGER, noteCount INTEGER'

function createMain(file, entryFile) {
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE note (${MAIN_COLUMNS})`)
  db.exec(`CREATE TABLE note_book (${MAIN_COLUMNS})`)
  db.exec(`CREATE TABLE root (${MAIN_COLUMNS})`)
  db.exec('CREATE TABLE db_state (id INTEGER PRIMARY KEY, stateKey TEXT, stateValue TEXT)')
  db.prepare('INSERT INTO db_state (stateKey, stateValue) VALUES (?, ?)').run('appVersion', '8.2.52')

  const insertBook = db.prepare(`INSERT INTO note_book
    (fileId, title, parentId, modifyTime, del, domain, size, summary, entryPath, encrypted, dir)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  // The virtual root lives in `root`, not in `note_book` (real schema); it only
  // appears here as the parentId of top-level folders.
  insertBook.run(BOOK_A, 'Alpha 目录', ROOT_ID, at('2026-01-01T00:00:00Z'), 0, 0, 0, '', '', 0, 1)
  insertBook.run(BOOK_B, 'Beta 子目录', BOOK_A, at('2026-01-01T00:00:00Z'), 0, 0, 0, '', '', 0, 1)
  insertBook.run(BOOK_C_TRASH, 'Gamma 回收站目录', ROOT_ID, at('2026-01-01T00:00:00Z'), 1, 0, 0, '', '', 0, 1)

  const insertNote = db.prepare(`INSERT INTO note
    (fileId, title, parentId, modifyTime, del, domain, size, summary, entryPath, encrypted, dir)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  insertNote.run(NOTE_PRIMARY, 'Alpha 计划', BOOK_A, TIMES[NOTE_PRIMARY], 0, 0, 100, 'summary', '', 0, 0)
  insertNote.run(NOTE_SECOND, 'Beta 记录', BOOK_B, TIMES[NOTE_SECOND], 0, 0, 80, '', '', 0, 0)
  insertNote.run(NOTE_TRASH, 'Gamma 回收站笔记', BOOK_B, TIMES[NOTE_TRASH], 1, 0, 50, '', '', 0, 0)
  insertNote.run(NOTE_LOCAL, 'Delta 本地文件', ROOT_ID, TIMES[NOTE_LOCAL], 0, 1,
    Buffer.byteLength(FILE_BODY, 'utf8'), '', entryFile, 0, 0)
  insertNote.run(NOTE_EMPTY, 'Epsilon 空正文', BOOK_A, TIMES[NOTE_EMPTY], 0, 0, 0, '', '', 0, 0)
  db.close()
}

function createContent(file) {
  const db = new DatabaseSync(file)
  db.exec(`CREATE VIRTUAL TABLE contenttable USING fts5(fileId, content, title, erased, isUpdateContent)`)
  const insert = db.prepare('INSERT INTO contenttable (fileId, content, title, erased, isUpdateContent) VALUES (?, ?, ?, ?, ?)')
  for (const [fileId, body] of Object.entries(BODIES)) {
    // A deliberately stale title: the plugin must read titles from `main`.
    insert.run(fileId, body, 'STALE-TITLE', 0, 0)
  }
  db.close()
}

function createSearch(file) {
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE file_content_table (
    file_id TEXT PRIMARY KEY, folder_id TEXT, file_title TEXT, file_type INTEGER,
    modified_time INTEGER, deleted INTEGER, erased INTEGER, starred INTEGER,
    is_collection INTEGER, share_type INTEGER, tags TEXT, extra_info TEXT,
    file_content TEXT, creation_time INTEGER, file_size INTEGER DEFAULT 0)`)
  db.exec('CREATE VIRTUAL TABLE simple_fts_content_table USING fts5(file_id UNINDEXED, file_content)')
  const insert = db.prepare(`INSERT INTO file_content_table
    (file_id, folder_id, file_title, file_type, modified_time, deleted, erased, file_content)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  const parents = {
    [NOTE_PRIMARY]: BOOK_A,
    [NOTE_SECOND]: BOOK_B,
    [NOTE_TRASH]: BOOK_B,
    [NOTE_LOCAL]: ROOT_ID,
    [NOTE_EMPTY]: BOOK_A,
  }
  for (const [fileId, body] of Object.entries(BODIES)) {
    insert.run(fileId, parents[fileId], `SEARCH-TITLE-${fileId}`, 0, TIMES[fileId], fileId === NOTE_TRASH ? 1 : 0, 0, body)
  }
  db.close()
}

let fixture

before(async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'dsh-youdao-local-'))
  const appData = path.join(tmp, 'AppData')
  const root = path.join(appData, 'ynote-desktop')
  const dataDir = path.join(root, USER_ID, 'ynote-data')
  await mkdir(dataDir, { recursive: true })
  const entryFile = path.join(tmp, 'local-note.md')
  await writeFile(entryFile, FILE_BODY, 'utf8')
  const mainPath = path.join(dataDir, `${USER_ID}.db`)
  const contentPath = path.join(dataDir, `${USER_ID}-content.db`)
  const searchPath = path.join(dataDir, `${USER_ID}-search.db`)
  createMain(mainPath, entryFile)
  createContent(contentPath)
  createSearch(searchPath)
  fixture = { tmp, appData, root, dataDir, entryFile, mainPath, contentPath, searchPath }
})

after(async () => {
  try {
    await rm(fixture.tmp, { recursive: true, force: true })
  } catch {
    // Windows may still hold a mapping; a leftover temp dir must not fail tests.
  }
})

const harnessFor = async () => makeHarness({
  dshHome: await makeTempHome(),
  config: { localDbRoot: fixture.root },
})

test('isClientRunning：-wal 或最近 lastPushTime 才算活着；Node 版本门槛可读', () => {
  assert.equal(isClientRunning({ walBytes: 1 }), true)
  assert.equal(isClientRunning({ walBytes: 0, lastPushMs: Date.now() - 1000 }), true)
  assert.equal(isClientRunning({ walBytes: 0, lastPushMs: Date.now() - 60 * 60 * 1000 }), false)
  assert.equal(isClientRunning({ walBytes: 0 }), false)
  assert.equal(supportsLocalSqlite('22.4.0'), false)
  assert.equal(supportsLocalSqlite('22.5.0'), true)
  assert.match(sqliteRequirementMessage('20.11.0'), /22\.5/)
})

test('youdao_local_status：计数、schemaVersion、正文总量、warnings', async () => {
  const harness = await harnessFor()
  const value = await callTool(harness, 'youdao_local_status', {})
  assert.equal(value.ok, true)
  assert.equal(value.dbRoot, fixture.root)
  assert.equal(value.mainDb, fixture.mainPath)
  assert.equal(value.contentDb, fixture.contentPath)
  assert.equal(value.searchDb, fixture.searchPath)
  assert.equal(value.schemaVersion, '8.2.52')
  assert.deepEqual(value.counts, { notes: 4, notebooks: 2, trashNotes: 1, trashNotebooks: 1 })
  const expectedChars = BODIES[NOTE_PRIMARY].length + BODIES[NOTE_SECOND].length
    + BODIES[NOTE_TRASH].length + BODIES[NOTE_LOCAL].length
  assert.equal(value.bodyChars, expectedChars)
  assert.equal(value.lastModifiedAt, '2026-01-06T00:00:00.000Z')
  assert.equal(value.clientRunning, false)
  assert.equal(value.walBytes, 0)
  assert.ok(value.warnings.some((line) => /没有 -wal/.test(line)), '没有 -wal 时给一条提示')
  assertLossless(value, 'status')
})

test('youdao_local_status：-wal 存在时 clientRunning=true', async () => {
  const writer = new DatabaseSync(fixture.mainPath)
  writer.exec('PRAGMA journal_mode = WAL')
  writer.exec('PRAGMA wal_autocheckpoint = 0')
  writer.prepare("UPDATE note SET summary = 'live' WHERE fileId = ?").run(NOTE_PRIMARY)
  try {
    const harness = await harnessFor()
    const value = await callTool(harness, 'youdao_local_status', {})
    assert.equal(value.clientRunning, true)
    assert.ok(value.walBytes > 0, `-wal 应该有字节，实际 ${value.walBytes}`)
    assert.ok(!value.warnings.some((line) => /没有 -wal/.test(line)))
  } finally {
    writer.close()
  }
})

test('主库打不开时退回 backupDb，并在 warnings 里说明', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'dsh-youdao-backup-'))
  try {
    const dataDir = path.join(tmp, 'ynote-desktop', USER_ID, 'ynote-data')
    await mkdir(path.join(dataDir, 'backupDb'), { recursive: true })
    await copyFile(fixture.mainPath, path.join(dataDir, 'backupDb', '20260101.db'))
    await copyFile(fixture.contentPath, path.join(dataDir, `${USER_ID}-content.db`))
    await copyFile(fixture.searchPath, path.join(dataDir, `${USER_ID}-search.db`))
    await writeFile(path.join(dataDir, `${USER_ID}.db`), 'this is not a sqlite database', 'utf8')
    const harness = makeHarness({
      dshHome: await makeTempHome(),
      config: { localDbRoot: path.join(tmp, 'ynote-desktop') },
    })
    const status = await callTool(harness, 'youdao_local_status', {})
    assert.equal(status.ok, true)
    assert.equal(status.counts.notes, 4)
    assert.match(status.mainDb, /backupDb/)
    assert.match(status.warnings.join('\n'), /备份库/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('youdao_local_status：默认用 APPDATA 自动探测', async () => {
  const previous = process.env.APPDATA
  process.env.APPDATA = fixture.appData
  try {
    const harness = makeHarness({ dshHome: await makeTempHome() })
    const value = await callTool(harness, 'youdao_local_status', {})
    assert.equal(value.dbRoot, path.join(fixture.appData, 'ynote-desktop'))
    assert.equal(value.counts.notes, 4)
  } finally {
    if (previous === undefined) delete process.env.APPDATA
    else process.env.APPDATA = previous
  }
})

test('youdao_local_status：目录不存在 / 本地模式关掉时给可操作错误', async () => {
  const missing = makeHarness({
    dshHome: await makeTempHome(),
    config: { localDbRoot: path.join(fixture.tmp, 'no-such-dir') },
  })
  await assert.rejects(() => callTool(missing, 'youdao_local_status', {}), /不存在.*localDbRoot/s)

  const dshHome = await makeTempHome()
  const harness = makeHarness({ dshHome, config: { localDbRoot: fixture.root } })
  const configured = await callTool(harness, 'youdao_configure', { localEnabled: false })
  assert.equal(configured.localEnabled, false)
  await assert.rejects(() => callTool(harness, 'youdao_local_status', {}), /本地只读模式已关闭/)
  assert.equal((await readSettingsFile(dshHome)).localEnabled, false)
})

test('youdao_local_notebooks：两层级、noteCount、回收站开关', async () => {
  const harness = await harnessFor()
  const tree = await callTool(harness, 'youdao_local_notebooks', {})
  assert.deepEqual(tree.map((row) => [row.fileId, row.depth, row.parentId, row.noteCount, row.childCount]), [
    [BOOK_A, 0, null, 2, 1],
    [BOOK_B, 1, BOOK_A, 1, 0],
  ])
  const withTrash = await callTool(harness, 'youdao_local_notebooks', { includeTrash: true })
  assert.deepEqual(withTrash.map((row) => row.fileId), [BOOK_A, BOOK_B, BOOK_C_TRASH])
  assert.equal(withTrash.find((row) => row.fileId === BOOK_C_TRASH).depth, 0)
})

test('youdao_local_list：默认排序、字段与 hasBody', async () => {
  const harness = await harnessFor()
  const rows = await callTool(harness, 'youdao_local_list', {})
  assert.deepEqual(rows.map((row) => row.fileId), [NOTE_LOCAL, NOTE_PRIMARY, NOTE_SECOND, NOTE_EMPTY])
  const local = rows[0]
  assert.equal(local.domain, 1)
  assert.equal(local.notebook, null)
  assert.equal(local.notebookId, null)
  assert.equal(local.hasBody, true)
  assert.equal(local.updatedAt, '2026-01-06T00:00:00.000Z')
  assert.equal(local.title, 'Delta 本地文件')
  assert.equal(rows.find((row) => row.fileId === NOTE_EMPTY).hasBody, false)
  assert.equal(rows.find((row) => row.fileId === NOTE_PRIMARY).notebook, 'Alpha 目录')
})

test('youdao_local_list：notebook / q / since / until / limit / offset / includeTrash', async () => {
  const harness = await harnessFor()
  const byName = await callTool(harness, 'youdao_local_list', { notebook: 'Alpha' })
  assert.deepEqual(byName.map((row) => row.fileId), [NOTE_PRIMARY, NOTE_EMPTY])
  const byId = await callTool(harness, 'youdao_local_list', { notebook: BOOK_B })
  assert.deepEqual(byId.map((row) => row.fileId), [NOTE_SECOND])
  assert.deepEqual(await callTool(harness, 'youdao_local_list', { notebook: '不存在' }), [])

  const byTitle = await callTool(harness, 'youdao_local_list', { q: 'beta' })
  assert.deepEqual(byTitle.map((row) => row.fileId), [NOTE_SECOND])

  const since = await callTool(harness, 'youdao_local_list', { since: '2026-01-04' })
  assert.deepEqual(since.map((row) => row.fileId), [NOTE_LOCAL, NOTE_PRIMARY, NOTE_SECOND])
  const until = await callTool(harness, 'youdao_local_list', { until: '2026-01-04' })
  assert.deepEqual(until.map((row) => row.fileId), [NOTE_SECOND, NOTE_EMPTY])

  const page = await callTool(harness, 'youdao_local_list', { limit: 2, offset: 1 })
  assert.deepEqual(page.map((row) => row.fileId), [NOTE_PRIMARY, NOTE_SECOND])
  const trash = await callTool(harness, 'youdao_local_list', { includeTrash: true })
  assert.ok(trash.some((row) => row.fileId === NOTE_TRASH))
  await assert.rejects(() => callTool(harness, 'youdao_local_list', { since: 'not-a-date' }), /ISO 日期/)
})

test('youdao_local_read：entryPath 优先于库里的旧副本', async () => {
  const harness = await harnessFor()
  const value = await callTool(harness, 'youdao_local_read', { fileId: NOTE_LOCAL })
  assert.equal(value.source, 'entryPath')
  assert.equal(value.bodyText, FILE_BODY)
  assert.ok(!value.bodyText.includes('DB-OLD'), '不能拿库里的旧副本')
  assert.equal(value.bodyFormat, 'markdown')
  assert.equal(value.truncated, false)
  assert.equal(value.totalChars, Array.from(FILE_BODY).length)
  assert.equal(value.title, 'Delta 本地文件')
})

test('youdao_local_read：按字符截断、空正文、plain 判定', async () => {
  const harness = await harnessFor()
  const short = await callTool(harness, 'youdao_local_read', { fileId: NOTE_PRIMARY, maxChars: 5 })
  assert.equal(short.bodyText.length, 5)
  assert.equal(short.truncated, true)
  assert.equal(short.totalChars, Array.from(BODIES[NOTE_PRIMARY]).length)
  assert.equal(short.bodyFormat, 'markdown')

  const empty = await callTool(harness, 'youdao_local_read', { fileId: NOTE_EMPTY })
  assert.equal(empty.bodyText, '')
  assert.equal(empty.source, 'db')
  assert.equal(empty.totalChars, 0)
  assert.equal(empty.bodyFormat, 'plain')

  const plain = await callTool(harness, 'youdao_local_read', { fileId: NOTE_SECOND })
  assert.equal(plain.bodyFormat, 'plain')
  assert.equal(plain.notebook, 'Beta 子目录')
  await assert.rejects(() => callTool(harness, 'youdao_local_read', { fileId: 'NOPE' }), /没找到/)
  await assert.rejects(() => callTool(harness, 'youdao_local_read', { fileId: ' ' }), /fileId 不能为空/)
})

test('youdao_local_search：LIKE 命中、snippet、notebook 过滤、短词拒绝', async () => {
  const harness = await harnessFor()
  const hits = await callTool(harness, 'youdao_local_search', { q: 'keyword' })
  assert.deepEqual(hits.map((row) => row.fileId), [NOTE_LOCAL, NOTE_PRIMARY, NOTE_SECOND])
  for (const hit of hits) {
    assert.match(hit.snippet, /keyword/i)
    assert.ok(hit.snippet.length <= 'keyword'.length + 120)
    assert.ok(hit.title && !hit.title.startsWith('STALE'), '标题必须来自 main')
  }
  assert.equal(hits[0].notebook, null)
  assert.equal(hits[1].notebook, 'Alpha 目录')

  const inA = await callTool(harness, 'youdao_local_search', { q: 'keyword', notebook: 'Alpha' })
  assert.deepEqual(inA.map((row) => row.fileId), [NOTE_PRIMARY])
  const trashWord = await callTool(harness, 'youdao_local_search', { q: '回收站' })
  assert.deepEqual(trashWord, [], '回收站里的笔记不算命中')
  const limited = await callTool(harness, 'youdao_local_search', { q: 'keyword', limit: 1 })
  assert.equal(limited.length, 1)
  await assert.rejects(() => callTool(harness, 'youdao_local_search', { q: 'x' }), /至少 2 个字符/)
})

test('youdao_local_search：搜索库缺失时退回内容库', async () => {
  const off = `${fixture.searchPath}.off`
  await rename(fixture.searchPath, off)
  try {
    const harness = await harnessFor()
    const hits = await callTool(harness, 'youdao_local_search', { q: 'keyword' })
    assert.deepEqual(hits.map((row) => row.fileId), [NOTE_LOCAL, NOTE_PRIMARY, NOTE_SECOND])
    assert.match(hits[0].snippet, /keyword/)
  } finally {
    await rename(off, fixture.searchPath)
  }
})

test('youdao_configure：localEnabled / localDbRoot 写进设置文件', async () => {
  const dshHome = await makeTempHome()
  const harness = makeHarness({ dshHome })
  const configured = await callTool(harness, 'youdao_configure', {
    localEnabled: true,
    localDbRoot: fixture.root,
  })
  assert.equal(configured.localEnabled, true)
  assert.equal(configured.localDbRoot, fixture.root)
  assert.equal((await readSettingsFile(dshHome)).localDbRoot, fixture.root)
  const status = await callTool(harness, 'youdao_status', {})
  assert.equal(status.localEnabled, true)
  assert.equal(status.localDbRoot, fixture.root)
})

test('纯函数：截断按字符（emoji 不劈开）、格式判定、snippet 边界', () => {
  assert.equal(clampLocalMaxChars(0), 20000)
  const body = composeLocalBody('a😀b', { maxChars: 2 })
  assert.equal(body.bodyText, 'a😀')
  assert.equal(body.totalChars, 3)
  assert.equal(body.truncated, true)
  assert.equal(detectBodyFormat('- item\n- item'), 'markdown')
  assert.equal(detectBodyFormat('普通的一句话'), 'plain')
  assert.equal(snippetAround('abcdef', 'cd', 1), 'bcde')
  const tree = buildNotebookTree({
    rows: [{ fileId: 'b', title: 'B', parentId: 'a', del: 0 }, { fileId: 'a', title: 'A', parentId: 'x', del: 0 }],
    noteCounts: new Map([['a', 2]]),
  })
  assert.deepEqual(tree.map((row) => [row.fileId, row.depth, row.parentId]), [['a', 0, null], ['b', 1, 'a']])
})

test('表缺列：status 报 schemaVersion + 缺列，列表给可操作错误', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'dsh-youdao-schema-'))
  try {
    const dataDir = path.join(tmp, 'ynote-desktop', USER_ID, 'ynote-data')
    await mkdir(dataDir, { recursive: true })
    const mainPath = path.join(dataDir, `${USER_ID}.db`)
    const db = new DatabaseSync(mainPath)
    // Missing entryPath/encrypted on purpose: the client renamed them.
    db.exec(`CREATE TABLE note (fileId TEXT PRIMARY KEY, title TEXT, parentId TEXT, modifyTime INTEGER,
      del INTEGER, domain INTEGER, size INTEGER, dir INTEGER)`)
    db.exec(`CREATE TABLE note_book (${MAIN_COLUMNS})`)
    db.exec('CREATE TABLE db_state (id INTEGER PRIMARY KEY, stateKey TEXT, stateValue TEXT)')
    db.prepare('INSERT INTO db_state (stateKey, stateValue) VALUES (?, ?)').run('appVersion', '9.9.9')
    db.close()
    const content = new DatabaseSync(path.join(dataDir, `${USER_ID}-content.db`))
    content.exec('CREATE VIRTUAL TABLE contenttable USING fts5(fileId, content)')
    content.close()
    const harness = makeHarness({
      dshHome: await makeTempHome(),
      config: { localDbRoot: path.join(tmp, 'ynote-desktop') },
    })
    const status = await callTool(harness, 'youdao_local_status', {})
    assert.equal(status.ok, false)
    assert.equal(status.schemaVersion, '9.9.9')
    assert.equal(status.counts.notes, null)
    assert.match(status.warnings.join('\n'), /缺列/)
    await assert.rejects(
      () => callTool(harness, 'youdao_local_list', {}),
      /缺列.*schemaVersion|schemaVersion.*缺列/s,
    )
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('本地库相关源码：只有 SELECT/PRAGMA，永远 readOnly，不写 dbRoot', async () => {
  const files = ['local-db.js', 'local-queries.js', 'local-tools.js', 'local-md.js']
  const writeSql = /\b(INSERT\s+INTO|UPDATE\s+["'`\w.]+\s+SET|DELETE\s+FROM|DROP\s+(TABLE|INDEX|VIEW)|ALTER\s+TABLE)\b/i
  const writeFs = /\b(writeFile|appendFile|mkdir|unlink|rename|copyFile|rm|rmdir)\s*\(/
  for (const name of files) {
    const text = await readFile(path.join(SRC_DIR, name), 'utf8')
    assert.doesNotMatch(text, writeSql, `${name} 不许有写 SQL`)
    assert.doesNotMatch(text, writeFs, `${name} 不许写 dbRoot`)
  }
  const dbCode = await readFile(path.join(SRC_DIR, 'local-db.js'), 'utf8')
  assert.match(dbCode, /readOnly:\s*true/)
  assert.doesNotMatch(dbCode, /readOnly:\s*false/)
  assert.doesNotMatch(dbCode, /immutable\s*[:=]\s*(1|true)/i)
  assert.match(dbCode, /PRAGMA busy_timeout/)
  assert.match(dbCode, /PRAGMA query_only/)
})

test('本地 list 的 SQL 也是一条 SELECT（没有拼接写语句）', () => {
  const fake = {
    prepare(sql) {
      return {
        all() {
          assert.match(sql, /^\s*SELECT\b/i)
          return []
        },
      }
    },
  }
  assert.deepEqual(queryListNotes(fake, {}), [])
})
