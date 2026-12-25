/**
 * `src/settings.js` 的规整测试。
 *
 * 重点不是"能解析"，而是**坏输入落到哪个方向**：
 * 拼错的档位必须回 `off`（什么都不删），而不是猜一个相近档位去删东西。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULT_SETTINGS,
  describeRetention,
  isAutomatic,
  normalizeAgeBasis,
  normalizeIntervalDays,
  normalizeRetentionTier,
  normalizeSettings,
  normalizeTrigger,
  RETENTION_IDS,
  RETENTION_TIERS,
  retentionTierOf,
} from '../src/settings.js'

test('七个档位 + off 是全部合法 id', () => {
  assert.deepEqual([...RETENTION_IDS], ['off', '1m', '2m', '3m', '6m', '1y', '2y', '3y'])
})

test('档位天数按 30 / 365 折算（可复现，不受月份长短影响）', () => {
  const byId = Object.fromEntries(RETENTION_TIERS.map((tier) => [tier.id, tier.days]))
  assert.equal(byId['1m'], 30)
  assert.equal(byId['2m'], 60)
  assert.equal(byId['3m'], 90)
  assert.equal(byId['6m'], 180)
  assert.equal(byId['1y'], 365)
  assert.equal(byId['2y'], 730)
  assert.equal(byId['3y'], 1095)
})

test('拼错的档位一律回 off（失败方向是「什么都不删」）', () => {
  for (const bad of ['6M', '1year', '30d', '', null, undefined, 42, {}, '  ']) {
    assert.equal(normalizeRetentionTier(bad), 'off', `${String(bad)} 应该回 off`)
  }
})

test('两侧空白被容忍（" 1m " 是合法档位，不是拼错）', () => {
  assert.equal(normalizeRetentionTier(' 1m '), '1m')
})

test('围栏：off 的档位对象是 null', () => {
  assert.equal(retentionTierOf('off'), null)
  assert.equal(retentionTierOf('1y').days, 365)
})

test('间隔只认 1/3/7 三档，低于一天夹到一天', () => {
  assert.equal(normalizeIntervalDays(0), 1)
  assert.equal(normalizeIntervalDays(0.5), 1)
  assert.equal(normalizeIntervalDays(2), 3)
  assert.equal(normalizeIntervalDays(5), 7)
  assert.equal(normalizeIntervalDays(999), 7)
  assert.equal(normalizeIntervalDays('abc'), 1)
})

test('触发方式只有 scheduled 才算定时', () => {
  assert.equal(normalizeTrigger('scheduled'), 'scheduled')
  assert.equal(normalizeTrigger('SCHEDULED'), 'manual')
  assert.equal(normalizeTrigger(undefined), 'manual')
})

test('年龄基准只有 createdAt 才算创建时间', () => {
  assert.equal(normalizeAgeBasis('createdAt'), 'createdAt')
  assert.equal(normalizeAgeBasis('mtime'), 'mtime')
  assert.equal(normalizeAgeBasis('whatever'), 'mtime')
})

test('默认设置：档位 off、手动、连带清临时文件开、孤儿关', () => {
  const settings = normalizeSettings()
  assert.equal(settings.retentionTier, 'off')
  assert.equal(settings.trigger, 'manual')
  assert.equal(settings.ageBasis, 'mtime')
  assert.equal(settings.cleanTempFiles, true)
  assert.equal(settings.cleanOrphanTempFiles, false)
  assert.deepEqual(settings, { ...DEFAULT_SETTINGS })
})

test('坏掉一个字段不连累其它字段', () => {
  const settings = normalizeSettings({ retentionTier: '胡乱写的', trigger: 'scheduled', ageBasis: 'createdAt' })
  assert.equal(settings.retentionTier, 'off')
  assert.equal(settings.trigger, 'scheduled')
  assert.equal(settings.ageBasis, 'createdAt')
})

test('显式 false 才关开关（字符串 "false" 与 0 也算关）', () => {
  assert.equal(normalizeSettings({ cleanTempFiles: false }).cleanTempFiles, false)
  assert.equal(normalizeSettings({ cleanTempFiles: 'false' }).cleanTempFiles, false)
  assert.equal(normalizeSettings({ cleanTempFiles: 0 }).cleanTempFiles, false)
  assert.equal(normalizeSettings({ cleanTempFiles: 'yes' }).cleanTempFiles, true)
})

test('profile 传进来的值当兜底，文件里的值优先', () => {
  const settings = normalizeSettings({ trigger: 'scheduled' }, { retentionTier: '1y', trigger: 'manual' })
  assert.equal(settings.retentionTier, '1y')
  assert.equal(settings.trigger, 'scheduled')
})

test('isAutomatic：必须「非 off」且「定时」两个条件同时成立', () => {
  assert.equal(isAutomatic({ retentionTier: '1y', trigger: 'scheduled' }), true)
  assert.equal(isAutomatic({ retentionTier: 'off', trigger: 'scheduled' }), false)
  assert.equal(isAutomatic({ retentionTier: '1y', trigger: 'manual' }), false)
})

test('describeRetention 说清档位与时间基准', () => {
  assert.match(describeRetention({ retentionTier: 'off' }), /不自动删除/)
  assert.match(describeRetention({ retentionTier: '1y', ageBasis: 'mtime' }), /最后活动时间超过 365 天/)
  assert.match(describeRetention({ retentionTier: '3m', ageBasis: 'createdAt' }), /创建时间超过 90 天/)
})
