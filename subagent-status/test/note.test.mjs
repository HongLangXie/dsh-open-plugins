/**
 * 诊断日志 `note` 的测试：宿主写 `<DSH_HOME>/subagent-status/client.log`。
 *
 * 钉死契约里的四件事：
 *   1. 一行一条 JSON，字段齐全（`at` / `event` / `sessionId` / `detail`），**没有 undefined**；
 *   2. 截断：`event` 60、`detail` 200；`sessionId` 只认 `[A-Za-z0-9._:-]`，其余写 null；
 *   3. 有界：文件超过 200 行就重写成最近 200 行（原子写，不留 `.tmp`）；
 *   4. 写失败**不抛**：`{ file, lines:null }`；面板方法只把异常包成 `note-failed` 信封。
 *
 * 跑：node --test test/note.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { CLIENT_LOG_MAX_LINES, writeClientNote } from '../index.js'
import { createPanelService } from '../src/panel.js'

/** Windows 上临时目录可能刚写完还被占用，rm 会抛 EPERM；重试几次再放弃。 */
async function rmWithRetry(dir, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (i + 1)))
    }
  }
  // 最后一次仍失败就吞掉：清理失败不该让用例红（临时目录由系统回收）
}

/** 每个用例一个临时 DSH_HOME，结束就删（不留垃圾）。 */
async function tempHome(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'subagent-status-note-'))
  t.after(() => rmWithRetry(home))
  return home
}

/** 读日志成行（空文件 = 空数组）。 */
async function readLines(file) {
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  return text.split('\n').filter((line) => line.trim() !== '')
}

test('writeClientNote：一行一条 JSON，字段齐全，event/detail 截断，sessionId 白名单', async (t) => {
  const home = await tempHome(t)
  const file = path.join(home, 'subagent-status', 'client.log')

  const first = await writeClientNote(home, { event: 'x'.repeat(80), sessionId: 'session-aaaa1111bbbb', detail: 'y'.repeat(260) })
  assert.equal(first.file, file)
  assert.equal(first.lines, 1)

  const second = await writeClientNote(home, { event: 'diag', sessionId: '../etc/passwd', detail: null })
  assert.equal(second.lines, 2)
  await writeClientNote(home, {}) // 什么都不给：event 空串、其余 null，字段仍然齐全
  const lines = await readLines(file)
  assert.equal(lines.length, 3)

  const rows = lines.map((line) => JSON.parse(line))
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['at', 'detail', 'event', 'sessionId'], '字段齐全')
    assert.ok(!JSON.stringify(row).includes('undefined'), '不许出现 undefined')
    assert.equal(typeof row.event, 'string')
    assert.equal(typeof row.at, 'string')
    assert.ok(!Number.isNaN(Date.parse(row.at)))
  }
  assert.equal(rows[0].event.length, 60, 'event 截断到 60')
  assert.equal(rows[0].detail.length, 200, 'detail 截断到 200')
  assert.equal(rows[0].sessionId, 'session-aaaa1111bbbb')
  assert.equal(rows[1].sessionId, null, '不合法 sessionId 写 null')
  assert.equal(rows[1].detail, null)
  assert.equal(rows[2].event, '', 'event 永远是字符串')
  assert.equal(rows[2].sessionId, null)
  assert.equal(rows[2].detail, null)
})

test('writeClientNote：超过 200 行重写成最近 200 行（原子写，不留 .tmp）', async (t) => {
  const home = await tempHome(t)
  const file = path.join(home, 'subagent-status', 'client.log')
  await mkdir(path.dirname(file), { recursive: true })
  const seeded = Array.from({ length: CLIENT_LOG_MAX_LINES }, (_, index) => JSON.stringify({
    at: '2026-10-22T00:00:00.000Z', event: `old-${index + 1}`, sessionId: null, detail: null,
  }))
  await writeFile(file, `${seeded.join('\n')}\n`, 'utf8')

  const result = await writeClientNote(home, { event: 'newest' })
  assert.equal(CLIENT_LOG_MAX_LINES, 200)
  assert.equal(result.lines, CLIENT_LOG_MAX_LINES)

  const rows = (await readLines(file)).map((line) => JSON.parse(line))
  assert.equal(rows.length, 200, '文件里最多 200 行')
  assert.equal(rows[0].event, 'old-2', '最旧的 old-1 被挤掉')
  assert.equal(rows.at(-1).event, 'newest', '新的一行在最后')
  assert.deepEqual(await readdir(path.dirname(file)), ['client.log'], '原子写不留临时文件')
})

test('writeClientNote：写失败不抛，返回 { file, lines:null }', async (t) => {
  const home = await tempHome(t)
  // 把 `subagent-status` 建成**文件**：mkdir 会失败，日志写不进去。
  await writeFile(path.join(home, 'subagent-status'), 'not a directory', 'utf8')
  const result = await writeClientNote(home, { event: 'boom' })
  assert.equal(result.file, path.join(home, 'subagent-status', 'client.log'))
  assert.equal(result.lines, null)
})

test('note 服务：信封 ok / lines 透传；依赖缺失与抛错都是信封，绝不抛过界', async () => {
  const missing = createPanelService({})
  assert.deepEqual(await missing.note({ event: 'x' }), {
    ok: false,
    error: { code: 'note-unavailable', message: '客户端日志依赖还没就绪（或形状不对）：暂时记不了诊断日志。' },
  })

  const calls = []
  const service = createPanelService({
    note: async (request) => {
      calls.push(request)
      return { file: 'C:/fake/.dsh/subagent-status/client.log', lines: 3 }
    },
  })
  const result = await service.note({ event: 'diag', sessionId: 'session-1', detail: 'why' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { file: 'C:/fake/.dsh/subagent-status/client.log', lines: 3 })
  assert.deepEqual(calls, [{ event: 'diag', sessionId: 'session-1', detail: 'why' }])

  const failedWrite = createPanelService({ note: async () => ({ file: 'C:/fake/client.log', lines: null }) })
  assert.deepEqual((await failedWrite.note({})).value, { file: 'C:/fake/client.log', lines: null }, '写失败仍是 ok:true')

  const boom = createPanelService({ note: async () => { throw new Error('日志炸了') } })
  const failed = await boom.note({})
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'note-failed')
  assert.match(failed.error.message, /日志炸了/)

  const messy = await createPanelService({ note: async () => ({ file: undefined, lines: 'abc' }) }).note({})
  assert.deepEqual(messy.value, { file: null, lines: null }, '形状不对的返回值写成无损 JSON')
})
