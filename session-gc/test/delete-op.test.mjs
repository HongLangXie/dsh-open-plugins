/**
 * `src/delete-op.js` 的删除流程测试。
 *
 * 用真实临时目录跑完整流程（不 mock fs）：这才能证明
 * 「先复制、验证、再删原目录」这个顺序真的成立，以及失败时不会留下
 * "文件没了、隔离区也没有"的状态。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  assessDeletable,
  batchDir,
  deleteOneSession,
  jobOwnership,
  listBatches,
  newBatchId,
  purgeBatch,
  trashRoot,
  writeBatchManifest,
} from '../src/delete-op.js'

const ID = 'session-109b8d08-35bc-4662-8c20-97aadf121912'

/** 造一个假宿主：sessions/agents/jobs 都可控，没有 workspaceRegistry（测"拿不到怎么办"）。 */
function makeCtx({ loaded = false, running = false, jobs = null, sessionsBroken = false } = {}) {
  const services = {
    sessions: {
      get(id) {
        if (sessionsBroken) throw new Error('boom')
        return loaded && id === ID ? { id } : undefined
      },
    },
    agents: { get: () => ({ status: running ? 'running' : 'idle' }) },
    jobs: jobs === null ? null : jobs,
  }
  return {
    get(name) {
      return services[name]
    },
  }
}

/** 造一份最小的 DSH_HOME（含会话目录与投影缓存）。 */
async function makeHome() {
  const home = await mkdtemp(path.join(os.tmpdir(), 'session-gc-home-'))
  const workspace = '--test-workspace--'
  const sessionDir = path.join(home, 'sessions', workspace, ID)
  await mkdir(sessionDir, { recursive: true })
  await writeFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'z'.repeat(1000))
  const projectionDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  await mkdir(projectionDir, { recursive: true })
  await writeFile(path.join(projectionDir, `${ID}.json`), JSON.stringify({ version: 7, record: {} }))
  return { home, workspace, sessionDir, projectionDir }
}

test('newBatchId：可读、含毫秒、两次不同', () => {
  const a = newBatchId(Date.UTC(2026, 10, 26, 12, 34, 56))
  const b = newBatchId(Date.UTC(2026, 10, 26, 12, 34, 56))
  assert.match(a, /^2026-11-26T12-34-56/)
  assert.notEqual(a, b)
})

test('assessDeletable：冷会话 + 已归档 + 不钉住 → 可删', () => {
  const assessment = assessDeletable(makeCtx(), { id: ID, archived: true, pinned: false }, { requireArchived: true })
  assert.equal(assessment.deletable, true)
  assert.deepEqual(assessment.blockers, [])
})

test('assessDeletable：活会话拦住（三种活状态都拦）', () => {
  for (const mode of [{ loaded: true }, { loaded: true, running: true }, { sessionsBroken: true }]) {
    const assessment = assessDeletable(makeCtx(mode), { id: ID, archived: true }, { requireArchived: true })
    assert.equal(assessment.deletable, false, `${JSON.stringify(mode)} 应该被拦`)
    assert.ok(assessment.blockers.some((blocker) => blocker.startsWith('liveness-')))
  }
})

test('assessDeletable：requireArchived 时未归档/未知都拦；不要求时放行', () => {
  const undone = assessDeletable(makeCtx(), { id: ID, archived: false }, { requireArchived: true })
  assert.ok(undone.blockers.includes('not-archived'))

  const unknown = assessDeletable(makeCtx(), { id: ID, archived: null }, { requireArchived: true })
  assert.ok(unknown.blockers.includes('archived-unknown'))

  const forced = assessDeletable(makeCtx(), { id: ID, archived: false }, { requireArchived: false })
  assert.equal(forced.deletable, true, '强制删除不看归档状态')
})

test('assessDeletable：钉住的一律拦，即使强制删除', () => {
  const assessment = assessDeletable(makeCtx(), { id: ID, archived: true, pinned: true }, { requireArchived: false })
  assert.equal(assessment.deletable, false)
  assert.ok(assessment.blockers.includes('pinned'))
})

test('jobOwnership：宿主没有任务服务 → clear（该机制不存在，就不可能有会话持有任务）', () => {
  assert.equal(jobOwnership(makeCtx({ jobs: null }), ID), 'clear')
})

test('jobOwnership：服务存在但读不出来 → unknown（= 不删）', () => {
  assert.equal(jobOwnership(makeCtx({ jobs: {} }), ID), 'unknown')
  assert.equal(jobOwnership(makeCtx({ jobs: { list() { throw new Error('boom') } } }), ID), 'unknown')
  assert.equal(jobOwnership(makeCtx({ jobs: { list: () => 'not-an-array' } }), ID), 'unknown')
  const throwing = { get() { throw new Error('service exploded') } }
  assert.equal(jobOwnership(throwing, ID), 'unknown')
})

test('jobOwnership：会话还持有后台任务时报 owned', () => {
  const ctx = makeCtx({ jobs: { list: () => [{ sessionId: ID }] } })
  assert.equal(jobOwnership(ctx, ID), 'owned')
  const free = makeCtx({ jobs: { list: () => [] } })
  assert.equal(jobOwnership(free, ID), 'clear')
})

test('assessDeletable：持有后台任务 / 任务服务坏掉都拦', () => {
  const owned = assessDeletable(makeCtx({ jobs: { list: () => [{ sessionId: ID }] } }), { id: ID, archived: true })
  assert.ok(owned.blockers.includes('owns-background-job'))

  const broken = assessDeletable(makeCtx({ jobs: { list() { throw new Error('boom') } } }), { id: ID, archived: true })
  assert.ok(broken.blockers.includes('job-ownership-unknown'))
})

test('deleteOneSession：搬走会话目录与投影缓存，原位置清空', async () => {
  const { home, workspace, sessionDir } = await makeHome()
  try {
    const ctx = makeCtx({ jobs: { list: () => [] } })
    const batchId = newBatchId()
    const record = await deleteOneSession(ctx, {
      dshHome: home,
      batchId,
      session: { id: ID, dirPath: sessionDir, dirName: ID, workspace, bytes: 1000, archived: true, pinned: false },
      requireArchived: true,
    })

    assert.equal(record.ok, true, record.error ?? '')
    assert.equal(record.bytes, 1000)
    assert.equal(record.moved.length >= 1, true)

    // 原目录没了
    await assert.rejects(stat(sessionDir))
    // 隔离区里有东西
    const restored = await readFile(path.join(batchDir(home, batchId), 'sessions', workspace, ID, 'session.v4.jsonl.zstd'), 'utf8')
    assert.equal(restored.length, 1000)
    // 归档 id 残留要如实标记
    assert.equal(record.leftoverArchivedId, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('deleteOneSession：连 <DSH_HOME>/shots/<会话id>/ 一起搬进隔离区', async () => {
  const { home, workspace, sessionDir } = await makeHome()
  const shotsDir = path.join(home, 'shots', ID)
  await mkdir(shotsDir, { recursive: true })
  await writeFile(path.join(shotsDir, 'shot-a.png'), 'png')
  try {
    const ctx = makeCtx({ jobs: { list: () => [] } })
    const batchId = newBatchId()
    const record = await deleteOneSession(ctx, {
      dshHome: home,
      batchId,
      session: { id: ID, dirPath: sessionDir, dirName: ID, workspace, bytes: 1000, archived: true, pinned: false },
      requireArchived: true,
    })
    assert.equal(record.ok, true, record.error ?? '')
    assert.equal(record.shots?.removed, true)
    await assert.rejects(stat(shotsDir))
    const moved = await readFile(path.join(batchDir(home, batchId), 'shots', ID, 'shot-a.png'), 'utf8')
    assert.equal(moved, 'png')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('deleteOneSession：活会话拒绝，且原文件一个字节都不动', async () => {  const { home, workspace, sessionDir } = await makeHome()
  try {
    const ctx = makeCtx({ loaded: true, jobs: { list: () => [] } })
    const record = await deleteOneSession(ctx, {
      dshHome: home,
      batchId: newBatchId(),
      session: { id: ID, dirPath: sessionDir, dirName: ID, workspace, bytes: 1000, archived: true },
      requireArchived: true,
    })
    assert.equal(record.ok, false)
    assert.match(record.error, /不满足删除条件/)
    const still = await readFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'utf8')
    assert.equal(still.length, 1000, '被拦下时绝不能动原文件')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('deleteOneSession：会话 id 为空直接失败，不做任何事', async () => {
  const { home } = await makeHome()
  try {
    const record = await deleteOneSession(makeCtx(), { dshHome: home, batchId: newBatchId(), session: {} })
    assert.equal(record.ok, false)
    assert.match(record.error, /id 为空/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('listBatches：按批次倒序列出，带体积与会话数', async () => {
  const { home } = await makeHome()
  try {
    await writeBatchManifest(home, '2026-11-26T12-00-00-aaa', { sessions: [ID], createdAt: 'x', totals: { sessions: 1, bytes: 10 } })
    await writeFile(path.join(trashRoot(home), '2026-11-26T12-00-00-aaa', 'data.bin'), 'abc')
    const batches = await listBatches(home)
    assert.equal(batches.length, 1)
    assert.equal(batches[0].id, '2026-11-26T12-00-00-aaa')
    assert.equal(batches[0].sessions, 1)
    assert.equal(batches[0].files, 2, 'manifest.json + data.bin')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('purgeBatch：真删掉，且拒绝不合法的批次 id', async () => {
  const { home } = await makeHome()
  try {
    const batchId = '2026-11-26T12-00-00-bbb'
    await writeBatchManifest(home, batchId, { sessions: [] })
    await writeFile(path.join(trashRoot(home), batchId, 'data.bin'), 'abc')

    const purged = await purgeBatch(home, batchId)
    assert.equal(purged.ok, true)
    assert.equal(purged.files, 2)
    await assert.rejects(stat(batchDir(home, batchId)))

    for (const bad of ['', '../etc', 'a/b', 'a\\b', null, '..']) {
      const result = await purgeBatch(home, bad)
      assert.equal(result.ok, false, `${String(bad)} 应该被拒`)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('purgeBatch：空批次报错而不是"成功删了 0 个"', async () => {
  const { home } = await makeHome()
  try {
    const result = await purgeBatch(home, '2026-11-26T12-00-00-none')
    assert.equal(result.ok, false)
    assert.match(result.error, /空的或不存在/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
