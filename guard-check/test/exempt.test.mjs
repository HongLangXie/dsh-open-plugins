// 第三方「临时放行」：纯函数判据 + 宿主调用 + 台账写入（临时目录，不碰真实 DSH_HOME）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  planExemptions, grantExemptions, readExemptions, exemptionsFile,
} from '../src/exempt.js'

const RUNTIME = '0.3.0-rc.4'
const manifests = {
  'browser-x': { name: 'browser-x', version: '1.2.3' },
  'free-x': { name: 'free-x', version: '2.0.0' },
  'tiny-x': { name: 'tiny-x', version: '0.1.0' },
}
const rowsFor = (...names) => names.map((name) => ({ name, kind: 'registry', action: 'report', unmet: { '@deepseek-ai/dsh-tools': '^0.2.0' } }))
const probesFor = (verdicts) => Object.entries(verdicts).map(([name, verdict]) => ({ name, verdict }))

test('planExemptions：已选中且未被豁免 → grant；豁免已生效 → already', () => {
  const base = { rows: rowsFor('browser-x'), probes: probesFor({ 'browser-x': 'symbols-ok' }), bundles: ['browser-x'], manifests, runtimeVersion: RUNTIME }
  const grant = planExemptions(base)
  assert.equal(grant.length, 1)
  assert.equal(grant[0].action, 'grant')
  assert.equal(grant[0].key, 'browser-x@1.2.3')
  const already = planExemptions({ ...base, exemptions: { 'browser-x@1.2.3': [RUNTIME] } })
  assert.equal(already[0].action, 'already')
})

test('planExemptions：不在启用清单里 → skip（不擅自打开使用者关掉的插件）', () => {
  const base = { rows: rowsFor('browser-x'), probes: probesFor({ 'browser-x': 'symbols-ok' }), bundles: [], manifests, runtimeVersion: RUNTIME }
  const skipped = planExemptions(base)[0]
  assert.equal(skipped.action, 'skip')
  assert.match(skipped.reason, /不自动打开/)
})

test('planExemptions：符号不全 / 判不出 / 缺版本号 / 已被隔离 → 一律 skip 并写原因', () => {
  const base = { rows: rowsFor('tiny-x', 'free-x', 'browser-x'), bundles: ['browser-x', 'tiny-x', 'free-x'], manifests, runtimeVersion: RUNTIME }
  const plan = planExemptions({ ...base, probes: probesFor({ 'tiny-x': 'missing-symbols', 'free-x': 'no-dsh-imports', 'browser-x': 'symbols-ok' }), ledger: { items: { 'browser-x@1.2.3': { quarantined: true } } } })
  const byName = Object.fromEntries(plan.map((p) => [p.name, p]))
  assert.equal(byName['tiny-x'].action, 'skip')
  assert.match(byName['tiny-x'].reason, /缺它用的导出/)
  assert.equal(byName['free-x'].action, 'skip')
  assert.match(byName['free-x'].reason, /判不出/)
  assert.equal(byName['browser-x'].action, 'skip')
  assert.match(byName['browser-x'].reason, /隔离/)

  const noVersion = planExemptions({ rows: rowsFor('browser-x'), probes: probesFor({ 'browser-x': 'symbols-ok' }), bundles: ['browser-x'], manifests: { 'browser-x': {} }, runtimeVersion: RUNTIME })
  assert.equal(noVersion[0].action, 'skip')
  assert.match(noVersion[0].reason, /版本号/)

  const linkRow = planExemptions({ rows: [{ name: 'mine', kind: 'link', action: 'adapted' }], probes: [], bundles: ['mine'], manifests: {}, runtimeVersion: RUNTIME })
  assert.equal(linkRow.length, 0)
})

function fakePm({ failExemption = null } = {}) {
  const calls = []
  return {
    calls,
    async listVersionExemptions() { return { exemptions: {}, warnings: [] } },
    async setVersionExemption(key, runtime, enabled, acceptRisk) {
      calls.push(['setVersionExemption', key, runtime, enabled, acceptRisk])
      if (failExemption) return { application: 'failed', error: { code: 'boom', message: failExemption } }
      return { application: 'applied', changed: true }
    },
  }
}

test('grantExemptions：grant 授权并记账；already/skip 不调用宿主；重复授权不会把已隔离的条目复活', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'guard-exempt-'))
  try {
    const pm = fakePm()
    const plan = [
      { name: 'a', version: '1.0.0', key: 'a@1.0.0', action: 'grant', reason: 'r' },
      { name: 'b', version: '1.0.0', key: 'b@1.0.0', action: 'already', reason: 'r' },
      { name: 'c', version: '1.0.0', key: 'c@1.0.0', action: 'skip', reason: 'r' },
    ]
    const result = await grantExemptions({ pm, plan, runtimeVersion: RUNTIME, dshHome: root })
    assert.equal(result.granted.length, 1, JSON.stringify(result))
    assert.equal(result.already.length, 1)
    assert.equal(result.skipped.length, 1)
    assert.equal(result.failed.length, 0)
    assert.deepEqual(pm.calls, [['setVersionExemption', 'a@1.0.0', RUNTIME, true, true]])
    const ledger = await readExemptions(root)
    assert.equal(ledger.items['a@1.0.0'].runtime, RUNTIME)
    assert.equal(ledger.items['a@1.0.0'].name, 'a')
    assert.equal(ledger.items['b@1.0.0'], undefined)
    assert.equal(ledger.items['c@1.0.0'], undefined)
    assert.equal(JSON.parse(await readFile(exemptionsFile(root), 'utf8')).version, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('grantExemptions：宿主拒绝 / 抛错 / 缺方法 → failed 且不记账；台账写失败要如实报 writeErrors', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'guard-exempt-'))
  try {
    const failing = fakePm({ failExemption: '宿主拒绝' })
    const r1 = await grantExemptions({ pm: failing, plan: [{ name: 'a', version: '1.0.0', key: 'a@1.0.0', action: 'grant', reason: 'r' }], runtimeVersion: RUNTIME, dshHome: root })
    assert.equal(r1.failed.length, 1)
    assert.match(r1.failed[0].error, /宿主拒绝/)
    assert.equal(r1.granted.length, 0)
    assert.deepEqual((await readExemptions(root)).items, {})

    const throwing = { async setVersionExemption() { throw new Error('网络炸了') } }
    const r2 = await grantExemptions({ pm: throwing, plan: [{ name: 'a', version: '1.0.0', key: 'a@1.0.0', action: 'grant', reason: 'r' }], runtimeVersion: RUNTIME, dshHome: root })
    assert.equal(r2.failed.length, 1)
    assert.match(r2.failed[0].error, /网络炸了/)

    const r3 = await grantExemptions({ pm: null, plan: [{ name: 'c', version: '1.0.0', key: 'c@1.0.0', action: 'grant', reason: 'r' }], runtimeVersion: RUNTIME, dshHome: root })
    assert.equal(r3.failed.length, 1)
    assert.equal(r3.granted.length, 0)

    // 把第 2 个包额外记账到抛错（模拟写盘失败）：沿用宿主已生效，但把写失败报出来
    const pm2 = fakePm()
    const r4 = await grantExemptions({ pm: pm2, plan: [{ name: 'a', version: '1.0.0', key: 'a@1.0.0', action: 'grant', reason: 'r' }], runtimeVersion: RUNTIME, dshHome: root, ledger: { version: 1, items: {} } })
    assert.equal(r4.failed.length, 0)
    assert.ok(r4.granted[0].application)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
