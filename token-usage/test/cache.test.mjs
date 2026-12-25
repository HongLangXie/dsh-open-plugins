/**
 * 索引缓存（`src/cache.js`）的测试。
 *
 * 缓存层值得单独测，因为它的三种失败都是**静默**的：
 *   - 复用永远不命中（每次都全量解压 136 MB，宿主卡 5.9 秒）；
 *   - 坏 JSON / 版本不符让整次扫描失败（本来应该"当没有缓存"重扫）；
 *   - 保留期裁剪没生效（改小窗口后旧数字还在，界面上的"最近 12 个月"就是假话）。
 *
 * 全程用 `mkdtemp` 造的假 `DSH_HOME`，收尾删干净，不碰真实家目录。
 *
 * 跑：node --test test/cache.test.mjs
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { INDEX_VERSION, indexPath, loadIndex, readCache } from '../src/cache.js'
import { SESSION_FILE_NAME } from '../src/collector.js'

const MODEL = 'deepseek-v4.1-flash'
const DAY_MS = 24 * 60 * 60 * 1000
const homes = []

/** 假 DSH_HOME（统一收尾删除）。 */
async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'token-usage-'))
  homes.push(home)
  return home
}

after(async () => {
  for (const home of homes) await rm(home, { recursive: true, force: true })
})

/** 一条用量记录（缓存测试只关心 at / messageId 与几个数字）。 */
const record = (over = {}) => ({
  at: Date.now() - 60_000,
  provider: 'provider-a',
  model: MODEL,
  input: 100,
  output: 10,
  cacheRead: 5,
  reasoning: 2,
  messageId: 'msg-1',
  ...over,
})

/**
 * 按宿主的样子造一份会话日志：**多帧首尾相接**（不是单帧）。
 * 真日志就是这么存的，顺便让缓存路径也走一遍多帧解压。
 */
function compressLikeHost(events) {
  const lines = events.map((event) => `${JSON.stringify(event)}\n`)
  const mid = Math.max(1, Math.ceil(lines.length / 2))
  return Buffer.concat([
    zstdCompressSync(Buffer.from(lines.slice(0, mid).join(''), 'utf8')),
    zstdCompressSync(Buffer.from(lines.slice(mid).join(''), 'utf8')),
  ])
}

function sessionEvents(sessionId, rows) {
  return [
    { type: 'session', id: sessionId, createdAt: Date.now() - DAY_MS, delegationDepth: 0 },
    ...rows.map((row) => ({
      type: 'assistant/message',
      time: row.at,
      data: {
        message: { id: row.messageId, source: { provider: row.provider, model: row.model } },
        usage: {
          inputTokens: row.input,
          outputTokens: row.output,
          cacheReadTokens: row.cacheRead,
          reasoningTokens: row.reasoning ?? 0,
        },
      },
    })),
  ]
}

/** 在假 DSH_HOME 下写一个会话文件：`sessions/<工作区>/<会话>/session.v4.jsonl.zstd`。 */
async function writeSessionFile(home, { workspace, session, rows }) {
  const dir = join(home, 'sessions', workspace, session)
  await mkdir(dir, { recursive: true })
  const file = join(dir, SESSION_FILE_NAME)
  await writeFile(file, compressLikeHost(sessionEvents(session, rows)))
  return file
}

test('第一次 loadIndex 生成 token-usage/index.json，第二次复用缓存（不重新解压）', async () => {
  const home = await makeHome()
  const root = join(home, 'sessions')
  await writeSessionFile(home, {
    workspace: 'ws-1',
    session: 'session-aaa',
    rows: [
      record({ at: Date.now() - 120_000, messageId: 'msg-a' }),
      record({ at: Date.now() - 60_000, messageId: 'msg-b', input: 5 }),
    ],
  })

  const first = await loadIndex({ dshHome: home, root, retentionMonths: 3 })
  assert.equal(first.cache.ok, true, '第一次就要把缓存写出来')
  assert.equal(first.cache.file, indexPath(home))
  assert.ok(existsSync(indexPath(home)), '缓存文件落在 <DSH_HOME>/token-usage/index.json')
  assert.equal(existsSync(`${indexPath(home)}.tmp`), false, '原子写之后不许留下 .tmp')
  assert.equal(first.records.length, 2)
  assert.equal(first.stats.files, 1)
  assert.equal(first.stats.parsed, 1)
  assert.equal(first.stats.reused, 0)

  const cached = readCache(home)
  assert.equal(cached.ok, true)
  assert.equal(cached.index.version, INDEX_VERSION)

  const second = await loadIndex({ dshHome: home, root, retentionMonths: 3 })
  assert.equal(second.cache.ok, true)
  assert.ok(second.stats.reused > 0, `第二次必须复用缓存（reused=${second.stats.reused}）`)
  assert.equal(second.stats.parsed, 0, '文件没变就不该再解压')
  assert.deepEqual(second.records, first.records, '复用出来的记录必须与第一次一致')
})

test('坏缓存（非法 JSON）：readCache 报 problem，loadIndex 仍然成功并覆盖它', async () => {
  const home = await makeHome()
  const root = join(home, 'sessions')
  await writeSessionFile(home, {
    workspace: 'ws-1',
    session: 'session-aaa',
    rows: [record({ messageId: 'msg-a' })],
  })
  await mkdir(join(home, 'token-usage'), { recursive: true })
  await writeFile(indexPath(home), '{ 这不是 JSON', 'utf8')

  const bad = readCache(home)
  assert.equal(bad.ok, false)
  assert.equal(bad.index, null)
  assert.match(bad.problem, /JSON/, '要说清"不是合法 JSON"')

  const index = await loadIndex({ dshHome: home, root, retentionMonths: 3 })
  assert.equal(index.records.length, 1, '坏缓存不许让扫描失败')
  assert.equal(index.cache.ok, true, '重扫之后要写回一份好的')
  assert.ok(index.stats.warnings.some((message) => message.includes('缓存')), '坏缓存要留一条 warning')
  assert.equal(readCache(home).ok, true, '覆盖之后就是合法缓存了')
})

test('版本不符（version: 0）：当没有缓存处理，整份重扫', async () => {
  const home = await makeHome()
  const root = join(home, 'sessions')
  await writeSessionFile(home, {
    workspace: 'ws-1',
    session: 'session-aaa',
    rows: [record({ messageId: 'msg-a' })],
  })

  const first = await loadIndex({ dshHome: home, root, retentionMonths: 3 })
  assert.equal(first.stats.parsed, 1)

  const payload = JSON.parse(await readFile(indexPath(home), 'utf8'))
  assert.equal(payload.version, INDEX_VERSION)
  payload.version = 0
  await writeFile(indexPath(home), JSON.stringify(payload), 'utf8')

  const stale = readCache(home)
  assert.equal(stale.ok, false)
  assert.equal(stale.index, null)
  assert.match(stale.problem, /版本/, '要说清"版本不符"')

  const rebuilt = await loadIndex({ dshHome: home, root, retentionMonths: 3 })
  assert.equal(rebuilt.stats.reused, 0, '旧版本缓存一条都不许复用')
  assert.equal(rebuilt.stats.parsed, 1, '每个文件都重新解析')
  assert.equal(rebuilt.records.length, 1)
})

test('保留期裁剪：20 个月前的记录不进 index.records，文件条目仍在', async () => {
  const home = await makeHome()
  const root = join(home, 'sessions')
  const now = Date.now()
  const oldAt = now - 20 * 30 * DAY_MS
  await writeSessionFile(home, {
    workspace: 'ws-1',
    session: 'session-old',
    rows: [
      record({ at: oldAt, messageId: 'msg-old' }),
      record({ at: now - 60_000, messageId: 'msg-new' }),
    ],
  })

  const index = await loadIndex({ dshHome: home, root, retentionMonths: 3 })
  assert.equal(index.records.length, 1, '20 个月前的记录必须被裁掉')
  assert.equal(index.records[0].messageId, 'msg-new')
  assert.equal(index.stats.droppedByRetention, 1)

  const rel = join('ws-1', 'session-old', SESSION_FILE_NAME)
  assert.deepEqual(Object.keys(index.files), [rel], '文件条目保留（只裁记录）')
  assert.equal(index.files[rel].records.length, 1)
})

test('loadIndex：缺 dshHome / root 抛 TypeError；没有缓存是正常状态', async () => {
  await assert.rejects(() => loadIndex({ root: 'x' }), TypeError)
  await assert.rejects(() => loadIndex({ dshHome: 'x' }), TypeError)

  const home = await makeHome()
  assert.deepEqual(
    readCache(home),
    { ok: false, index: null, problem: null, bytes: 0 },
    '第一次跑：没有缓存不是错误（problem 必须是 null）',
  )
})
