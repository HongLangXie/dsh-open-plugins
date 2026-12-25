/**
 * Offline tests for the overwrite snapshots (`src/versions.js`): naming, the two-sided retention
 * (count + age), and the promise that a snapshot never breaks a save.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_KEEP_VERSIONS, DEFAULT_RETENTION_DAYS, MAX_KEEP_VERSIONS, MAX_RETENTION_DAYS, VERSION_MARK,
  DEFAULT_SWEEP_HOURS, isSweepDue, normalizeKeepVersions, normalizeRetentionDays, parseVersionName, planPrune, readFolders, readSweepState, rememberFolder,
  snapshotVersion, sweepVersions, versionStamp, versionTitleOf, writeSweepState, appendSweepLog,
} from '../src/versions.js'

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date(2026, 10, 3, 12, 0).getTime()

/** Fake api whose `listFiles` reflects creates and deletes, like the real folder would. */
function makeApi(files = []) {
  const calls = { create: [], append: [], deleted: [] }
  return {
    calls,
    files,
    async createDoc(args) {
      calls.create.push(args)
      const token = `ver${calls.create.length}`
      this.files = [{ token, name: args.title, type: 'docx' }, ...this.files]
      return { documentId: token }
    },
    async appendText(args) { calls.append.push(args); return {} },
    async listFiles() { return { files: this.files } },
    async deleteDoc(args) {
      calls.deleted.push(args)
      this.files = this.files.filter((file) => file.token !== args.id)
      return {}
    },
  }
}

/** One snapshot name for `title`, `daysAgo` days before NOW. */
const snap = (title, daysAgo, token = `old${daysAgo}`) => ({
  token,
  name: `${title}${VERSION_MARK}${versionStamp(NOW - daysAgo * DAY)}`,
  type: 'docx',
})

test('normalizeKeepVersions / normalizeRetentionDays: defaults and clamps', () => {
  assert.equal(normalizeKeepVersions(undefined), DEFAULT_KEEP_VERSIONS)
  assert.equal(normalizeKeepVersions(99), MAX_KEEP_VERSIONS)
  assert.equal(normalizeKeepVersions(0), 0)
  assert.equal(normalizeRetentionDays(undefined), DEFAULT_RETENTION_DAYS)
  assert.equal(normalizeRetentionDays(9999), MAX_RETENTION_DAYS)
  assert.equal(normalizeRetentionDays(0), 0, '0 = never expire by age')
})

test('versionTitleOf / parseVersionName: round-trip the base title and timestamp', () => {
  assert.equal(versionTitleOf('周报', NOW), `周报${VERSION_MARK}2026-11-03 12:00`)
  const parsed = parseVersionName({ token: 't', name: versionTitleOf('周报', NOW), type: 'docx' })
  assert.equal(parsed.base, '周报')
  assert.equal(parsed.at, NOW)
  assert.equal(parseVersionName({ name: '周报' }), null, 'a plain note is not a snapshot')
  assert.equal(parseVersionName({ name: `周报${VERSION_MARK}乱写` }), null)
})

test('planPrune: keeps the newest N per note, and drops anything past the age limit', () => {
  const files = [
    snap('周报', 0, 'a0'),
    snap('周报', 1, 'a1'),
    snap('周报', 2, 'a2'),
    snap('周报', 20, 'a20'),      // expired anyway
    snap('日志', 0, 'b0'),
    snap('日志', 30, 'b30'),      // expired
    { token: 'plain', name: '周报', type: 'docx' },
  ]
  const doomed = planPrune(files, { keep: 3, retentionDays: 7, now: NOW })
  const byReason = Object.fromEntries(doomed.map((entry) => [entry.token, entry.reason]))
  assert.equal(byReason.a20, 'age')
  assert.equal(byReason.b30, 'age')
  assert.equal(doomed.length, 2, '3 fresh 周报 kept; the 日志 pair leaves one after pruning')
})

test('planPrune: retention 0 disables the age rule, leaving only the count cap', () => {
  const files = [snap('周报', 0, 'a0'), snap('周报', 40, 'a40'), snap('周报', 80, 'a80'), snap('周报', 120, 'a120')]
  const doomed = planPrune(files, { keep: 3, retentionDays: 0, now: NOW })
  assert.deepEqual(doomed.map((entry) => entry.token), ['a120'])
  assert.equal(doomed[0].reason, 'count')
})

test('snapshotVersion: writes the old body into a snapshot and prunes what expired', async () => {
  const api = makeApi([snap('周报', 30, 'stale1'), snap('周报', 1, 'fresh1')])
  const out = await snapshotVersion({ api, text: '旧正文', title: '周报', keep: 3, retentionDays: 7, now: NOW })
  assert.equal(api.calls.create[0].title, `周报${VERSION_MARK}2026-11-03 12:00`)
  assert.deepEqual(api.calls.append[0], { id: 'ver1', text: '旧正文' })
  assert.deepEqual(api.calls.deleted.map((item) => item.id), ['stale1'], 'only the 30-day-old copy goes')
  assert.equal(out.pruned, 1)
})

test('snapshotVersion: keep=0 turns snapshots off', async () => {
  const api = makeApi()
  assert.equal(await snapshotVersion({ api, text: 'x', title: '周报', keep: 0 }), null)
  assert.equal(api.calls.create.length, 0)
})

test('snapshotVersion: empty body or a missing api is a no-op', async () => {
  const api = makeApi()
  assert.equal(await snapshotVersion({ api, text: '   ', title: '周报' }), null)
  assert.equal(await snapshotVersion({ text: 'x', title: '周报' }), null)
})

test('snapshotVersion: a failed copy returns null instead of breaking the save', async () => {
  const api = makeApi()
  api.createDoc = async () => { throw new Error('nope') }
  assert.equal(await snapshotVersion({ api, text: 'x', title: '周报' }), null)
})

test('snapshotVersion: a failed listing only costs the prune', async () => {
  const api = makeApi()
  api.listFiles = async () => { throw new Error('list down') }
  const out = await snapshotVersion({ api, text: '旧', title: '周报' })
  assert.equal(out.backupId, 'ver1')
  assert.equal(out.pruned, 0)
})

test('sweep helpers: folder registry and sweep state round-trip in a temp DSH_HOME', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-sweep-'))
  try {
    assert.deepEqual(await readFolders(home), [], 'no registry yet = nothing to sweep')
    await rememberFolder(home, 'fldA')
    await rememberFolder(home, '')
    await rememberFolder(home, 'fldA')
    assert.deepEqual(await readFolders(home), ['fldA', ''], 'idempotent, keeps the root token too')
    assert.deepEqual(await readSweepState(home), { lastAt: 0 })
    await writeSweepState(home, { lastAt: 12345 })
    assert.deepEqual(await readSweepState(home), { lastAt: 12345 })
    await appendSweepLog(home, 'sweep: folders=1 deleted=2')
    const log = await readFile(path.join(home, 'feishu', 'version-sweep.log'), 'utf8')
    assert.match(log, /deleted=2/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('sweepVersions: deletes expired and surplus copies across every remembered folder', async () => {
  const at = new Date(2026, 10, 3, 12, 0).getTime()
  const folders = {
    fldA: [snap('周报', 0, 'a0'), snap('周报', 30, 'a30'), snap('周报', 1, 'a1'), snap('周报', 2, 'a2'), snap('周报', 3, 'a3')],
    '': [snap('日志', 40, 'b40')],
  }
  const deleted = []
  const api = {
    async listFiles({ folderToken }) { return { files: folders[folderToken || ''] || [] } },
    async deleteDoc({ id }) { deleted.push(id); return {} },
  }
  const out = await sweepVersions({ api, folders: ['fldA', ''], keep: 3, retentionDays: 7, now: at })
  assert.equal(out.folders, 2)
  assert.deepEqual(deleted.sort(), ['a30', 'a3', 'b40'].sort(), '过期的一张 + 超额的一张 + 另一个文件夹里的过期件')
  assert.equal(out.expired, 2)
  assert.equal(out.overCount, 1)
})

test('isSweepDue: weekly default, 0 disables, a fresh install is due at once', () => {
  const HOUR = 60 * 60 * 1000
  assert.equal(DEFAULT_SWEEP_HOURS, 168, '默认一周一次')
  assert.equal(isSweepDue({ lastAt: 0, hours: 168 }), true, '没跑过就该跑')
  assert.equal(isSweepDue({ lastAt: 1000, hours: 168, now: 1000 + 100 * HOUR }), false, '100 小时还不够一周')
  assert.equal(isSweepDue({ lastAt: 1000, hours: 168, now: 1000 + 168 * HOUR }), true, '满 168 小时即到期')
  assert.equal(isSweepDue({ lastAt: 1000, hours: 0, now: 1000 + 9999 * HOUR }), false, '0 = 永不自动清')
  assert.equal(isSweepDue({ lastAt: 1000, hours: 168, now: 1000, force: true }), true, 'force 忽略间隔')
  assert.equal(isSweepDue({ lastAt: 1000, hours: 9999, now: 1000 + 500 * HOUR }), false, '超过上限按最大值算')
})
