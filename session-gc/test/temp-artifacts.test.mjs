/**
 * 临时产物清理测试（`src/temp-artifacts.js`）。
 *
 * 这一类的判据是**年龄**而不是会话归属，所以断言集中在三道闸门：
 * 只碰 `%TEMP%` 下 `dsh-*`、只碰超过保留期的、最近动过的跳过。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  EXCLUDED_PREFIX,
  IN_USE_WINDOW_MS,
  isTempArtifactPath,
  MAX_ARTIFACTS_PER_RUN,
  removeTempArtifacts,
  scanTempArtifacts,
  TEMP_ARTIFACT_PREFIX,
} from '../src/temp-artifacts.js'

const DAY = 86400000
const NOW = Date.UTC(2026, 11, 3, 0, 0, 0)

/** 造一个目录并把它（含内容）的时间设成 N 天前。 */
async function makeDir(root, name, { ageDays = 90, bytes = 100 } = {}) {
  const dir = path.join(root, name)
  await mkdir(dir, { recursive: true })
  if (bytes > 0) await writeFile(path.join(dir, 'payload.bin'), Buffer.alloc(bytes))
  const when = new Date(NOW - ageDays * DAY)
  await utimes(dir, when, when)
  if (bytes > 0) await utimes(path.join(dir, 'payload.bin'), when, when)
  return dir
}

test('前缀常量：只认 dsh-，排除 dsh-spill-', () => {
  assert.equal(TEMP_ARTIFACT_PREFIX, 'dsh-')
  assert.equal(EXCLUDED_PREFIX, 'dsh-spill-')
})

test('isTempArtifactPath：放行 dsh-* 与白名单 asar，拒绝 spill / 非 dsh / 空', () => {
  assert.equal(isTempArtifactPath(path.join('C:', 'tmp', 'dsh-subprocess-abc')), true)
  assert.equal(isTempArtifactPath(path.join('C:', 'tmp', 'dsh-boot-probe')), true)
  assert.equal(isTempArtifactPath(path.join('C:', 'tmp', 'asar')), true, 'asar 是白名单里的确切名字')
  assert.equal(isTempArtifactPath(path.join('C:', 'tmp', 'dsh-spill-abc')), false)
  assert.equal(isTempArtifactPath(path.join('C:', 'tmp', 'other-dir')), false)
  assert.equal(isTempArtifactPath(path.join('C:', 'tmp', 'dsh-')), false)
  assert.equal(isTempArtifactPath(''), false)
})

test('scanTempArtifacts：白名单 asar 也收，但仍受年龄门槛约束', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-gc-art-'))
  try {
    await makeDir(root, 'asar', { ageDays: 90, bytes: 500 })
    await makeDir(root, 'asar-fresh', { ageDays: 1, bytes: 500 })

    const scanned = await scanTempArtifacts({ tempDir: root, now: NOW, minAgeMs: 60 * DAY })
    assert.deepEqual(scanned.entries.map((entry) => entry.name), ['asar'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scanTempArtifacts：只收超过保留期的 dsh-*，跳过 spill 与新鲜目录', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-gc-art-'))
  try {
    await makeDir(root, 'dsh-old', { ageDays: 90 })
    await makeDir(root, 'dsh-fresh', { ageDays: 1 })
    await makeDir(root, 'dsh-spill-abc', { ageDays: 90 })
    await makeDir(root, 'not-dsh', { ageDays: 90 })

    const scanned = await scanTempArtifacts({ tempDir: root, now: NOW, minAgeMs: 60 * DAY })
    assert.equal(scanned.ok, true)
    assert.deepEqual(scanned.entries.map((entry) => entry.name), ['dsh-old'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scanTempArtifacts：最近 2 小时内动过的即使超过保留期也跳过（可能正在用）', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-gc-art-'))
  try {
    // 目录本身很老，但内容刚被写过 → mtime 是新的
    const dir = await makeDir(root, 'dsh-inuse', { ageDays: 90 })
    const now = new Date(NOW - 10 * 60 * 1000) // 10 分钟前
    await utimes(path.join(dir, 'payload.bin'), now, now)

    const scanned = await scanTempArtifacts({ tempDir: root, now: NOW, minAgeMs: 60 * DAY })
    assert.equal(scanned.entries.length, 0, '刚动过的不该被收')
    assert.ok(IN_USE_WINDOW_MS >= 60 * 60 * 1000, '在用窗口至少一小时')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scanTempArtifacts：空目录也算（测试跑完不收拾留下的正是这种）', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-gc-art-'))
  try {
    const dir = path.join(root, 'dsh-empty')
    await mkdir(dir, { recursive: true })
    const when = new Date(NOW - 90 * DAY)
    await utimes(dir, when, when)

    const scanned = await scanTempArtifacts({ tempDir: root, now: NOW, minAgeMs: 60 * DAY })
    assert.equal(scanned.entries.length, 1)
    assert.equal(scanned.entries[0].bytes, 0)
    assert.equal(scanned.entries[0].files, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scanTempArtifacts：按体积降序（先清大的）', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-gc-art-'))
  try {
    await makeDir(root, 'dsh-small', { ageDays: 90, bytes: 10 })
    await makeDir(root, 'dsh-big', { ageDays: 90, bytes: 5000 })

    const scanned = await scanTempArtifacts({ tempDir: root, now: NOW, minAgeMs: 60 * DAY })
    assert.deepEqual(scanned.entries.map((entry) => entry.name), ['dsh-big', 'dsh-small'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('removeTempArtifacts：真删掉，并报出字节数', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-gc-art-'))
  try {
    await makeDir(root, 'dsh-gone', { ageDays: 90, bytes: 300 })
    const scanned = await scanTempArtifacts({ tempDir: root, now: NOW, minAgeMs: 60 * DAY })
    const result = await removeTempArtifacts(scanned.entries)
    assert.equal(result.removed.length, 1)
    assert.equal(result.bytes, 300)
    assert.equal(result.failed.length, 0)

    const after = await scanTempArtifacts({ tempDir: root, now: NOW, minAgeMs: 60 * DAY })
    assert.equal(after.entries.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('removeTempArtifacts：路径守卫拒绝 spill 与非 dsh 路径', async () => {
  const result = await removeTempArtifacts([
    { dirPath: path.join(os.tmpdir(), 'dsh-spill-abc'), bytes: 1 },
    { dirPath: path.join(os.tmpdir(), 'not-dsh'), bytes: 1 },
  ])
  assert.equal(result.removed.length, 0)
  assert.equal(result.failed.length, 2)
  assert.match(result.failed[0].error, /refused/)
})

test('removeTempArtifacts：条数上限生效，超出的记 skipped', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-gc-art-'))
  try {
    for (let i = 0; i < 5; i += 1) await makeDir(root, `dsh-${i}`, { ageDays: 90, bytes: 10 })
    const scanned = await scanTempArtifacts({ tempDir: root, now: NOW, minAgeMs: 60 * DAY })
    const result = await removeTempArtifacts(scanned.entries, { maxCount: 2 })
    assert.equal(result.removed.length, 2)
    assert.equal(result.skipped, 3)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('removeTempArtifacts：字节上限——第一个永远进，之后装不下就跳过', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-gc-art-'))
  try {
    await makeDir(root, 'dsh-huge', { ageDays: 90, bytes: 5000 })
    await makeDir(root, 'dsh-tiny', { ageDays: 90, bytes: 10 })
    const scanned = await scanTempArtifacts({ tempDir: root, now: NOW, minAgeMs: 60 * DAY })
    const result = await removeTempArtifacts(scanned.entries, { maxBytes: 100 })
    assert.equal(result.removed.length, 1, '第一个（最大的）永远进')
    assert.equal(result.removed[0].name, 'dsh-huge')
    assert.equal(result.skipped, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('MAX_ARTIFACTS_PER_RUN 是有界常量（挡病态情况，真正的安全阀是字节上限）', () => {
  assert.ok(Number.isFinite(MAX_ARTIFACTS_PER_RUN))
  assert.ok(MAX_ARTIFACTS_PER_RUN > 0 && MAX_ARTIFACTS_PER_RUN <= 10000)
})
