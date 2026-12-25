/**
 * Note tools: list / read / create / append.
 *
 * The two write tests carry the weight: a refused write must not touch the
 * network, and an append must have written its backup **before** the push that
 * overwrites the note. Both are asserted through the fake server rather than by
 * reading the implementation.
 */
import { readdirSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { writeSettingsFile } from '../src/settings.js'
import {
  COOKIE_HEADER, callTool, fakeCredentials, fakeYoudaoServer, makeHarness, makeTempHome,
} from './helpers.mjs'

const ROOT = 'ROOT-ID-0001'

const NODES = [
  { id: 'D-WORK', name: '工作', parentId: ROOT, isDir: true, body: '' },
  { id: 'D-ARCH', name: '归档', parentId: 'D-WORK', isDir: true, body: '' },
  { id: 'N-WEEK', name: '周报.md', parentId: 'D-WORK', isDir: false, body: '# 周报\n\n本周进度：一半。' },
  { id: 'N-OLD', name: '旧.md', parentId: 'D-ARCH', isDir: false, body: '旧的' },
  { id: 'N-RICH', name: '富文本.note', parentId: ROOT, isDir: false, body: '<?xml version="1.0"?><note><p>富文本段落</p></note>' },
]

const LONG_BODY = 'a'.repeat(1200)

/**
 * A harness with the fixture cookie seeded, a fake API behind it, and (when
 * asked) read-only already turned off.
 */
async function setup(options = {}) {
  const dshHome = await makeTempHome()
  const backups = path.join(dshHome, 'youdao', 'backups')
  const server = fakeYoudaoServer({
    nodes: options.nodes ?? NODES,
    // Recorded at push time: proves the backup exists *before* the write.
    onPush: () => {
      try {
        return readdirSync(backups).length
      } catch {
        return -1
      }
    },
    ...(options.server ?? {}),
  })
  const credentials = fakeCredentials()
  await credentials.modifyRecord('youdao/cookie', () => ({ kind: 'api-key', key: COOKIE_HEADER }))
  if (options.readOnly === false) await writeSettingsFile(dshHome, { readOnly: false })
  const harness = makeHarness({ dshHome, credentials, fetchImpl: server.fetchImpl, sleep: async () => {} })
  return { dshHome, backups, server, credentials, harness }
}

// -------------------------------------------------------------------- list

test('youdao_list：列一层，目录在前，带完整路径与修改时间', async () => {
  const { harness } = await setup()
  const result = await callTool(harness, 'youdao_list', {})
  assert.equal(result.path, '/')
  assert.equal(result.dirId, ROOT)
  assert.equal(result.recursive, false)
  assert.equal(result.returned, 2)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.entries.map((entry) => entry.path), ['/工作', '/富文本.note'])
  assert.equal(result.entries[0].isDir, true)
  assert.equal(result.entries[1].isDir, false)
  assert.match(result.entries[0].modifiedAt, /^2026-10-01T08:30:00\.000Z$/)
})

test('youdao_list：可以列子目录', async () => {
  const { harness } = await setup()
  const result = await callTool(harness, 'youdao_list', { path: '/工作' })
  assert.deepEqual(result.entries.map((entry) => entry.path), ['/工作/归档', '/工作/周报.md'])
})

test('youdao_list：recursive=true 会展开子目录', async () => {
  const { harness } = await setup()
  const result = await callTool(harness, 'youdao_list', { recursive: true })
  const paths = result.entries.map((entry) => entry.path)
  assert.ok(paths.includes('/工作/归档/旧.md'), paths.join(' , '))
  assert.ok(paths.includes('/工作/周报.md'))
  assert.equal(result.scannedDirs, 3)
})

test('youdao_list：limit 生效并如实标 truncated', async () => {
  const { harness } = await setup()
  const result = await callTool(harness, 'youdao_list', { limit: 1 })
  assert.equal(result.returned, 1)
  assert.equal(result.total, 2)
  assert.equal(result.truncated, true)
})

test('youdao_list：路径指向笔记时明确拒绝（别让人以为它是空目录）', async () => {
  const { harness } = await setup()
  await assert.rejects(() => callTool(harness, 'youdao_list', { path: '/工作/周报.md' }), /不是目录/)
})

// -------------------------------------------------------------------- read

test('youdao_read：.md 原样返回，不做任何"清洗"', async () => {
  const { harness } = await setup()
  const result = await callTool(harness, 'youdao_read', { path: '/工作/周报.md' })
  assert.equal(result.format, 'md')
  assert.equal(result.formatFrom, 'name')
  assert.equal(result.text, '# 周报\n\n本周进度：一半。')
  assert.equal(result.truncated, false)
  assert.equal(result.noteId, 'N-WEEK')
  assert.equal(result.name, '周报.md')
})

test('youdao_read：XML 富文本降级成可读文本', async () => {
  const { harness } = await setup()
  const result = await callTool(harness, 'youdao_read', { path: '/富文本.note' })
  assert.equal(result.format, 'xml')
  assert.ok(result.text.includes('富文本段落'))
  assert.ok(!result.text.includes('<'))
})

test('youdao_read：按 maxChars 截断，并报总长', async () => {
  const { harness } = await setup({
    nodes: [...NODES, { id: 'N-LONG', name: '长文.md', parentId: ROOT, isDir: false, body: LONG_BODY }],
  })
  const result = await callTool(harness, 'youdao_read', { path: '/长文.md', maxChars: 1000 })
  assert.equal(result.chars, 1000)
  assert.equal(result.totalChars, 1200)
  assert.equal(result.truncated, true)
  assert.equal(result.text.length, 1000)
})

test('youdao_read：只给 id 时按正文判断格式，名称留空而不是瞎猜', async () => {
  const { harness } = await setup()
  const result = await callTool(harness, 'youdao_read', { id: 'N-WEEK' })
  assert.equal(result.noteId, 'N-WEEK')
  assert.equal(result.name, '')
  assert.equal(result.formatFrom, 'content')
  assert.equal(result.format, 'md')
  assert.equal(result.text, '# 周报\n\n本周进度：一半。')
})

test('youdao_read：path/id 都不给时报错，路径指向目录时也报错', async () => {
  const { harness } = await setup()
  await assert.rejects(() => callTool(harness, 'youdao_read', {}), /path 或 id/)
  await assert.rejects(() => callTool(harness, 'youdao_read', { path: '/工作' }), /目录/)
})

// ------------------------------------------------------------------ create

test('youdao_note_create：只读模式下拒绝，且一个请求都没发', async () => {
  const { harness, server } = await setup()
  await assert.rejects(
    () => callTool(harness, 'youdao_note_create', { title: '新笔记', content: 'x', confirm: true }),
    /只读模式/,
  )
  assert.equal(server.calls.length, 0)
})

test('youdao_note_create：缺 confirm 也拒绝，仍不发请求', async () => {
  const { harness, server } = await setup({ readOnly: false })
  await assert.rejects(
    () => callTool(harness, 'youdao_note_create', { title: '新笔记', content: 'x' }),
    /confirm/,
  )
  assert.equal(server.calls.length, 0)
})

test('youdao_note_create：两道门都过了才真写（domain=1、自动补 .md）', async () => {
  const { harness, server } = await setup({ readOnly: false })
  const result = await callTool(harness, 'youdao_note_create', {
    title: '新笔记', content: '# 你好', confirm: true,
  })
  assert.equal(result.ok, true)
  assert.match(result.id, /^WEB[0-9a-f]{32}$/)
  assert.equal(result.name, '新笔记.md')
  assert.equal(result.path, '/新笔记.md')
  const form = server.pushLog[0].form
  assert.equal(form.req_from, 'create')
  assert.equal(form.domain, '1')
  assert.equal(form.parentId, ROOT)
  assert.equal(form.name, '新笔记.md')
  assert.equal(form.bodyString, '# 你好')
  assert.equal(server.findById(result.id).body, '# 你好')
})

test('youdao_note_create：标题里带 / 直接拒绝（路径有歧义）', async () => {
  const { harness } = await setup({ readOnly: false })
  await assert.rejects(
    () => callTool(harness, 'youdao_note_create', { title: 'a/b', content: 'x', confirm: true }),
    /不能有 \//,
  )
})

// ------------------------------------------------------------------ append

test('youdao_note_append：先备份、再整篇写回，备份内容是追加前的正文', async () => {
  const { harness, server, backups } = await setup({ readOnly: false })
  const result = await callTool(harness, 'youdao_note_append', {
    path: '/工作/周报.md', content: '再补一句', confirm: true,
  })

  // push 表单：save + 正确的父目录 + 完整正文
  const pushed = server.pushLog[0].form
  assert.equal(pushed.req_from, 'save')
  assert.equal(pushed.fileId, 'N-WEEK')
  assert.equal(pushed.parentId, 'D-WORK')
  assert.equal(pushed.name, '周报.md')
  assert.equal(pushed.domain, '1')
  assert.equal(pushed.rootVersion, '-1')
  assert.ok(pushed.bodyString.startsWith('# 周报\n\n本周进度：一半。'))
  assert.ok(pushed.bodyString.endsWith('再补一句'))

  // 备份在 push 之前就已经落盘（onPush 在服务器收到请求的同一刻数文件）
  assert.equal(server.pushLog[0].observed, 1, '推送时备份必须已经存在')

  assert.equal(result.ok, true)
  assert.equal(result.addedChars, 4)
  assert.equal(result.charsBefore, '# 周报\n\n本周进度：一半。'.length)
  assert.equal(result.charsAfter, pushed.bodyString.length)
  assert.ok(result.backupPath.startsWith(backups), result.backupPath)

  const files = await readdir(backups)
  assert.equal(files.length, 1)
  assert.match(files[0], /^N-WEEK-\d{8}-\d{6}-\d{3}\.md$/)
  assert.equal(await readFile(path.join(backups, files[0]), 'utf8'), '# 周报\n\n本周进度：一半。')
  assert.equal(server.findById('N-WEEK').body, '# 周报\n\n本周进度：一半。\n\n再补一句')
})

test('youdao_note_append：只读模式下拒绝，连备份目录都不建', async () => {
  const { harness, server, backups } = await setup()
  await assert.rejects(
    () => callTool(harness, 'youdao_note_append', { path: '/工作/周报.md', content: 'x', confirm: true }),
    /只读模式/,
  )
  assert.equal(server.calls.length, 0)
  await assert.rejects(() => stat(backups), '没写就不该有目录')
})

test('youdao_note_append：缺 confirm 拒绝，一个请求都不发', async () => {
  const { harness, server } = await setup({ readOnly: false })
  await assert.rejects(
    () => callTool(harness, 'youdao_note_append', { path: '/工作/周报.md', content: 'x' }),
    /confirm/,
  )
  assert.equal(server.calls.length, 0)
})

test('youdao_note_append：富文本笔记拒绝追加（不猜结构、不改任何东西）', async () => {
  const { harness, server } = await setup({ readOnly: false })
  await assert.rejects(
    () => callTool(harness, 'youdao_note_append', { path: '/富文本.note', content: 'x', confirm: true }),
    /富文本/,
  )
  assert.equal(server.pushLog.length, 0)
  assert.equal(server.findById('N-RICH').body, NODES.find((node) => node.id === 'N-RICH').body)
})

test('youdao_note_append：只给 id 也能找到父目录并追加', async () => {
  const { harness, server } = await setup({ readOnly: false })
  const result = await callTool(harness, 'youdao_note_append', {
    id: 'N-OLD', content: '追加一行', confirm: true,
  })
  assert.equal(result.id, 'N-OLD')
  assert.equal(result.path, '/工作/归档/旧.md')
  const pushed = server.pushLog[0].form
  assert.equal(pushed.fileId, 'N-OLD')
  assert.equal(pushed.parentId, 'D-ARCH')
  assert.equal(pushed.name, '旧.md')
})

test('youdao_note_append：写回失败时错误里给出备份路径', async () => {
  const { harness, backups } = await setup({ readOnly: false, server: { pushFailure: 'quota exceeded' } })
  await assert.rejects(
    () => callTool(harness, 'youdao_note_append', { path: '/工作/周报.md', content: 'x', confirm: true }),
    (error) => {
      assert.match(error.message, /已备份到/)
      assert.ok(error.message.includes(backups), error.message)
      return true
    },
  )
  const files = await readdir(backups)
  assert.equal(files.length, 1, '失败也要留下备份')
})

test('youdao_note_append：空 content 直接拒绝', async () => {
  const { harness, server } = await setup({ readOnly: false })
  await assert.rejects(
    () => callTool(harness, 'youdao_note_append', { path: '/工作/周报.md', content: '', confirm: true }),
    /不能为空/,
  )
  assert.equal(server.calls.length, 0)
})
