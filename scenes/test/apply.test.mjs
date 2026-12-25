import test from 'node:test'
import assert from 'node:assert/strict'
import { applyScene } from '../src/apply.js'

function fakeManager(rows, log) {
  return {
    async setBundleEnabled(name, on) {
      log.push([name, on])
      const row = rows.find((r) => r.name === name)
      if (!row) return { error: { message: 'unknown' } }
      if (row.enabled === on) return { changed: false }
      row.enabled = on
      return { changed: true, application: 'applied' }
    },
  }
}

const rows = () => [
  { name: 'dsh-base', enabled: true, readOnlyReason: 'management-required' },
  { name: 'dsh-plugin-scenes', enabled: true },
  { name: 'dsh-plugin-ble', enabled: true },
  { name: 'dsh-plugin-game', enabled: false },
  { name: 'dsh-plugin-off', enabled: false },
  { name: 'dsh-plugin-later', enabled: false },
  { name: 'dsh-plugin-vpn', enabled: true },
]

const config = {
  version: 1,
  active: 'work',
  scenes: [
    { id: 'work', name: '工作', plugins: ['dsh-plugin-ble', 'dsh-plugin-later'] },
    { id: 'daily', name: '日常', plugins: ['dsh-plugin-game'] },
  ],
  common: ['dsh-plugin-vpn'],
}

test('切到日常：停用工作专属（含原本就关着的），启用日常专属；未归类与锁定不动', async () => {
  const list = rows()
  const log = []
  const manager = fakeManager(list, log)
  const result = await applyScene(manager, list, config, 'daily')
  assert.deepEqual(result.failed, [])
  assert.ok(log.some(([name, on]) => name === 'dsh-plugin-game' && on === true))
  assert.ok(log.some(([name, on]) => name === 'dsh-plugin-ble' && on === false))
  assert.ok(!log.some(([name]) => name === 'dsh-plugin-off' || name === 'dsh-plugin-later'))
  assert.ok(!log.some(([name]) => name === 'dsh-base' || name === 'dsh-plugin-scenes'))
  const byName = Object.fromEntries(list.map((r) => [r.name, r.enabled]))
  assert.equal(byName['dsh-plugin-game'], true)
  assert.equal(byName['dsh-plugin-ble'], false)
  assert.equal(byName['dsh-plugin-off'], false)
})

test('切回工作：游戏停用、工作启用；通用保持启用', async () => {
  const list = rows()
  list.find((r) => r.name === 'dsh-plugin-game').enabled = true
  list.find((r) => r.name === 'dsh-plugin-ble').enabled = false
  const log = []
  const result = await applyScene(fakeManager(list, log), list, config, 'work')
  assert.deepEqual(result.failed, [])
  const byName = Object.fromEntries(list.map((r) => [r.name, r.enabled]))
  assert.equal(byName['dsh-plugin-ble'], true)
  assert.equal(byName['dsh-plugin-game'], false)
  assert.equal(byName['dsh-plugin-vpn'], true)
})

test('不存在的场景报错；setBundleEnabled 失败如实进 failed', async () => {
  const list = rows()
  await assert.rejects(() => applyScene(fakeManager(list, []), list, config, 'nope'), /场景不存在/)
  const bad = fakeManager(list, [])
  bad.setBundleEnabled = async () => ({ error: { message: 'boom' } })
  const result = await applyScene(bad, list, config, 'daily')
  assert.equal(result.ok, false)
  assert.equal(result.failed.length, 2)
  assert.equal(result.failed[0].error, 'boom')
})
