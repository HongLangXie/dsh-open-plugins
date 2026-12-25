import test from 'node:test'
import assert from 'node:assert/strict'
import { buildModel, defaultConfig, desiredFor, sanitizeConfig } from '../src/store.js'

const rows = [
  { name: '@deepseek-ai/dsh-base', enabled: true, readOnlyReason: 'management-required' },
  { name: 'dsh-plugin-scenes', enabled: true },
  { name: 'dsh-plugin-ble', enabled: true },
  { name: 'dsh-plugin-vpn', enabled: true },
  { name: 'dsh-plugin-game', enabled: false },
  { name: 'dsh-plugin-off', enabled: false },
]

test('默认配置：工作=当前已启用插件，日常为空，系统与未启用不进场景', () => {
  const config = defaultConfig(rows)
  assert.equal(config.active, 'work')
  assert.deepEqual(config.scenes.map((s) => s.id), ['work', 'daily'])
  assert.deepEqual(config.scenes[0].plugins.sort(), ['dsh-plugin-ble', 'dsh-plugin-vpn'])
  assert.deepEqual(config.scenes[1].plugins, [])
})

test('模型：系统/基础设施锁定，未归类不参与切换', () => {
  const config = defaultConfig(rows)
  const model = buildModel(rows, config)
  const byName = Object.fromEntries(model.bundles.map((b) => [b.name, b]))
  assert.equal(byName['dsh-plugin-scenes'].kind, 'system')
  assert.equal(byName['dsh-plugin-scenes'].locked, true)
  assert.equal(byName['dsh-plugin-game'].kind, 'unassigned')
  assert.equal(byName['dsh-plugin-off'].kind, 'unassigned')
})

test('期望启用集：切到日常会停用工作专属；通用两边都留；未归类不碰', () => {
  const config = sanitizeConfig({
    scenes: [
      { id: 'work', name: '工作', plugins: ['dsh-plugin-ble', 'dsh-plugin-vpn'] },
      { id: 'daily', name: '日常', plugins: ['dsh-plugin-game'] },
    ],
    common: ['dsh-plugin-vpn'],
    active: 'daily',
  }, rows)
  const daily = desiredFor('daily', config)
  assert.ok(daily.enable.includes('dsh-plugin-game'))
  assert.ok(daily.disable.includes('dsh-plugin-ble'))
  assert.ok(daily.enable.includes('dsh-plugin-vpn'))
  assert.ok(!daily.disable.includes('dsh-plugin-off'))
  assert.ok(!daily.enable.includes('dsh-plugin-off'))
  const work = desiredFor('work', config)
  assert.ok(work.enable.includes('dsh-plugin-ble'))
  assert.ok(work.disable.includes('dsh-plugin-game'))
  assert.ok(work.enable.includes('dsh-plugin-vpn'))
})

test('校验：至少一个场景、id 唯一合法、common 与场景不重复、活动场景失效时回退第一个', () => {
  assert.throws(() => sanitizeConfig({ scenes: [] }, rows), /至少要有一个场景/)
  assert.throws(() => sanitizeConfig({ scenes: [{ id: 'A', name: 'x', plugins: [] }] }, rows), /id 不合法/)
  assert.throws(() => sanitizeConfig({ scenes: [{ id: 'a', name: 'x', plugins: [] }, { id: 'a', name: 'y', plugins: [] }] }, rows), /重复/)
  assert.throws(() => sanitizeConfig({ scenes: [{ id: 'a', name: '  ', plugins: [] }] }, rows), /不能为空/)
  const fixed = sanitizeConfig({
    scenes: [{ id: 'a', name: ' A ', plugins: ['dsh-plugin-ble', 'nope'] }],
    common: ['dsh-plugin-ble'],
    active: 'gone',
  }, rows)
  assert.equal(fixed.active, 'a')
  assert.deepEqual(fixed.scenes[0].plugins, [])
  assert.deepEqual(fixed.common, ['dsh-plugin-ble'])
  assert.deepEqual(fixed.scenes[0].name, 'A')
})

test('锁定插件不会被分配进场景或通用', () => {
  const config = sanitizeConfig({
    scenes: [{ id: 'a', name: 'A', plugins: ['dsh-plugin-scenes', 'dsh-plugin-ble'] }],
    common: ['@deepseek-ai/dsh-base'],
  }, rows)
  assert.deepEqual(config.common, [])
  assert.deepEqual(config.scenes[0].plugins, ['dsh-plugin-ble'])
})
