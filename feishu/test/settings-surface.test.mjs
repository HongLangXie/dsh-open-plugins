/**
 * Offline tests for the settings surface used by the settings page: effective values out,
 * whitelisted + clamped numbers in.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { FORM_FIELDS, readSettingsSurface, writeSettingsSurface } from '../src/settings-surface.js'
import { DEFAULTS, readSettings } from '../src/settings.js'

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-surface-'))
  try {
    await run(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

test('readSettingsSurface: filled-in values, the field list, and no secrets', () =>
  withHome(async (home) => {
    const surface = await readSettingsSurface(home)
    assert.equal(surface.values.backupVersions, DEFAULTS.backupVersions)
    assert.equal(surface.values.versionSweepHours, 168, '默认一周一次')
    assert.equal(surface.values.cacheTtlMinutes, 30)
    assert.equal(surface.fields.length, FORM_FIELDS.length)
    assert.ok(surface.fields.every((field) => typeof field.label === 'string' && Number.isFinite(field.min)))
    assert.equal('appSecret' in surface.values, false, '密钥永远不经过这个表单')
  }))

test('writeSettingsSurface: stores the numbers that were sent', () =>
  withHome(async (home) => {
    const out = await writeSettingsSurface(home, { backupVersions: 2, versionSweepHours: 24, backupRetentionDays: 30 })
    assert.equal(out.values.backupVersions, 2)
    assert.equal(out.values.versionSweepHours, 24)
    assert.equal(out.values.backupRetentionDays, 30)
    assert.deepEqual(out.changed.sort(), ['backupRetentionDays', 'backupVersions', 'versionSweepHours'])
    const stored = await readSettings(home)
    assert.equal(stored.backupVersions, 2, '真的落盘了')
  }))

test('writeSettingsSurface: out-of-range numbers are clamped, not stored raw', () =>
  withHome(async (home) => {
    const low = await writeSettingsSurface(home, { requestIntervalMs: 1, cacheTtlMinutes: 0 })
    assert.equal(low.values.requestIntervalMs, 300, '低于下限抬回 300')
    assert.equal(low.values.cacheTtlMinutes, 1, '0 被夹到下限 1 分钟')
    const high = await writeSettingsSurface(home, { backupVersions: 9999, versionSweepHours: 99999 })
    assert.equal(high.values.backupVersions, 20)
    assert.equal(high.values.versionSweepHours, 720)
  }))

test('writeSettingsSurface: unknown keys and non-numbers are ignored', () =>
  withHome(async (home) => {
    const out = await writeSettingsSurface(home, {
      appSecret: 'should-not-be-here',
      targetFolderToken: 'fldX',
      backupVersions: 'many',
      cacheTtlMinutes: 12,
    })
    assert.equal(out.values.cacheTtlMinutes, 12)
    assert.equal(out.values.backupVersions, DEFAULTS.backupVersions, '非数字被忽略')
    const stored = await readSettings(home)
    assert.equal(stored.targetFolderToken, '', '不在表单里的键不会被这个入口写进去')
    assert.equal('appSecret' in stored, false)
  }))

test('writeSettingsSurface: an empty patch changes nothing', () =>
  withHome(async (home) => {
    const out = await writeSettingsSurface(home, {})
    assert.deepEqual(out.changed, [])
    assert.equal((await readSettings(home)).backupVersions, DEFAULTS.backupVersions, '没有任何键被动过')
  }))
