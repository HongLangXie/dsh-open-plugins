// 版本不一致插件管理（managed.js + cleanup.js）：纯函数判据 + 宿主调用（临时目录，不碰真实 DSH_HOME）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { listVersionMismatches, setVersionMismatch, readActiveExemptions } from '../src/managed.js'
import { findStaleExemptionKeys, revokeStaleExemptions, splitExemptionKey, cleanupExpiredExemptions } from '../src/cleanup.js'
import { readExemptions, writeExemptions } from '../src/exempt.js'
import { unmetRequirements } from '../src/compat.js'

const RUNTIME = '0.3.0-rc.4'

async function makeProfile(t, { deps = {}, bundles = [], compat = null, ledger = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'guard-mismatch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dshHome = path.join(root, 'home')
  const profileDir = path.join(root, 'profile')
  await mkdir(dshHome, { recursive: true })
  await mkdir(path.join(profileDir, 'node_modules'), { recursive: true })
  const pkg = { name: 'p', dependencies: Object.fromEntries(Object.keys(deps).map((n) => [n, deps[n].spec ?? '1.0.0'])), dsh: { profile: { bundles } } }
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8')
  for (const [name, m] of Object.entries(deps)) {
    const dir = path.join(profileDir, 'node_modules', ...name.split('/'))
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify(m.manifest), 'utf8')
  }
  if (compat) await writeFile(path.join(profileDir, 'compatibility.json'), JSON.stringify(compat, null, 2), 'utf8')
  if (ledger) await writeExemptions(dshHome, ledger)
  return { dshHome, profileDir, root }
}

const OLD = (name) => ({ name, version: '1.0.0', engines: { dsh: '>=0.2.0 <0.3.0-0' } })
const NEW = (name) => ({ name, version: '1.1.0', engines: { dsh: '>=0.2.0 <0.4.0-0' } })

function fakeCtx({ buckets, failBundle = null, failExempt = null } = {}) {
  const calls = []
  const pm = {
    calls,
    async listVersionExemptions() { return { exemptions: buckets.compat, warnings: [] } },
    async setVersionExemption(key, runtime, enabled, acceptRisk) {
      calls.push(['setVersionExemption', key, runtime, enabled, acceptRisk])
      if (failExempt) return { application: 'failed', error: { message: failExempt } }
      if (enabled) (buckets.compat[key] ??= []).push(runtime)
      else { buckets.compat[key] = (buckets.compat[key] ?? []).filter((x) => x !== runtime); if (!buckets.compat[key].length) delete buckets.compat[key] }
      return { application: 'applied', changed: true }
    },
    async setBundleEnabled(name, enabled) {
      calls.push(['setBundleEnabled', name, enabled])
      if (failBundle) return { application: 'failed', error: { message: failBundle } }
      if (enabled) { if (!buckets.bundles.includes(name)) buckets.bundles.push(name) }
      else buckets.bundles = buckets.bundles.filter((x) => x !== name)
      return { application: 'applied', changed: true }
    },
  }
  return { ctx: { get: (key) => (key === 'pluginManager' ? pm : undefined) }, pm, calls, buckets }
}

test('listVersionMismatches：只列版本不符合当前运行时的；版本符合/满足的新版不在列表里', async (t) => {
  const { profileDir } = await makeProfile(t, {
    deps: { 'old-x': { manifest: OLD('old-x') }, 'fine-x': { manifest: { name: 'fine-x', version: '2.0.0', peerDependencies: { '@deepseek-ai/dsh-tools': '^0.3.0-rc.4' } } } },
    bundles: ['old-x'],
    compat: { 'old-x@1.0.0': [RUNTIME] },
  })
  const rows = await listVersionMismatches({ profileDir, runtimeVersion: RUNTIME, exemptions: { 'old-x@1.0.0': [RUNTIME] }, probeVerdicts: { 'old-x': 'symbols-ok' } })
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.name, 'old-x')
  assert.equal(row.key, 'old-x@1.0.0')
  assert.equal(row.enabled, true)
  assert.equal(row.exempted, true)
  assert.equal(row.canEnable, true)
  assert.match(JSON.stringify(row.unmet), /engines\.dsh/)
})

test('listVersionMismatches：缺导出的插件 canEnable=false；旧版本被换掉后 key 随 manifest version 变', async (t) => {
  const { profileDir } = await makeProfile(t, { deps: { 'broken-x': { manifest: OLD('broken-x') }, 'old-x': { manifest: OLD('old-x') } }, bundles: [] })
  const rows = await listVersionMismatches({ profileDir, runtimeVersion: RUNTIME, exemptions: {}, probeVerdicts: { 'broken-x': 'missing-symbols', 'old-x': 'symbols-ok' } })
  const by = Object.fromEntries(rows.map((r) => [r.name, r]))
  assert.equal(by['broken-x'].canEnable, false)
  assert.equal(by['old-x'].canEnable, true)
  assert.equal(by['old-x'].enabled, false)
})

test('setVersionMismatch 启用：授权精确版本豁免 + 加回启用清单 + 记台账；已授权的不重复授权', async (t) => {
  const { dshHome, profileDir } = await makeProfile(t, { deps: { 'old-x': { manifest: OLD('old-x') } }, bundles: [] })
  const buckets = { compat: {}, bundles: [] }
  const { ctx, pm } = fakeCtx({ buckets })
  const r1 = await setVersionMismatch({ ctx, dshHome, profileDir, runtimeVersion: RUNTIME, name: 'old-x', enabled: true, probe: 'symbols-ok', now: new Date('2026-12-22T04:00:00Z') })
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(r1.enabled, true)
  assert.equal(r1.key, 'old-x@1.0.0')
  assert.equal(r1.exempted, true)
  assert.deepEqual(buckets.compat, { 'old-x@1.0.0': [RUNTIME] })
  assert.deepEqual(buckets.bundles, ['old-x'])
  assert.deepEqual(pm.calls, [['setVersionExemption', 'old-x@1.0.0', RUNTIME, true, true], ['setBundleEnabled', 'old-x', true]])
  const ledger = await readExemptions(dshHome)
  assert.equal(ledger.items['old-x@1.0.0'].manual, true)
  assert.equal(ledger.items['old-x@1.0.0'].grantedAt, '2026-12-22T04:00:00.000Z')

  // 再调一次启用：豁免已在 → 不重复授权，只调 setBundleEnabled
  pm.calls.length = 0
  const r2 = await setVersionMismatch({ ctx, dshHome, profileDir, runtimeVersion: RUNTIME, name: 'old-x', enabled: true, now: new Date() })
  assert.equal(r2.ok, true)
  assert.deepEqual(pm.calls, [['setBundleEnabled', 'old-x', true]])
})

test('setVersionMismatch 启用：人工启用会清掉 quarantined 隔离标记（人工解禁）', async (t) => {
  const { dshHome, profileDir } = await makeProfile(t, { deps: { 'old-x': { manifest: OLD('old-x') } }, bundles: [] })
  const ledger = { version: 1, items: { 'old-x@1.0.0': { name: 'old-x', version: '1.0.0', runtime: RUNTIME, grantedAt: '2026-12-22T01:00:00Z', quarantined: true, quarantineReason: '崩了' } } }
  await writeExemptions(dshHome, ledger)
  const { ctx } = fakeCtx({ buckets: { compat: {}, bundles: [] } })
  const r = await setVersionMismatch({ ctx, dshHome, profileDir, runtimeVersion: RUNTIME, name: 'old-x', enabled: true })
  assert.equal(r.ok, true)
  const after = await readExemptions(dshHome)
  assert.equal(after.items['old-x@1.0.0'].quarantined, undefined)
  assert.equal(after.items['old-x@1.0.0'].manual, true)
})

test('setVersionMismatch 关闭：先停 bundle，再撤销那一对豁免，并清掉台账条目', async (t) => {
  const { dshHome, profileDir } = await makeProfile(t, {
    deps: { 'old-x': { manifest: OLD('old-x') } }, bundles: ['old-x'],
    compat: { 'old-x@1.0.0': [RUNTIME, '0.3.1'], 'other@1.0.0': [RUNTIME] },
    ledger: { version: 1, items: { 'old-x@1.0.0': { name: 'old-x', version: '1.0.0', runtime: RUNTIME, grantedAt: '2026-12-22T02:00:00Z' }, 'other@1.0.0': { name: 'other', version: '1.0.0', runtime: RUNTIME, grantedAt: '2026-12-22T02:00:00Z' } } },
  })
  const buckets = { compat: { 'old-x@1.0.0': [RUNTIME, '0.3.1'], 'other@1.0.0': [RUNTIME] }, bundles: ['old-x'] }
  const { ctx, pm } = fakeCtx({ buckets })
  const r = await setVersionMismatch({ ctx, dshHome, profileDir, runtimeVersion: RUNTIME, name: 'old-x', enabled: false })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.enabled, false)
  assert.equal(r.revoked, true)
  assert.deepEqual(pm.calls, [['setBundleEnabled', 'old-x', false], ['setVersionExemption', 'old-x@1.0.0', RUNTIME, false, true]])
  assert.deepEqual(buckets.bundles, [])
  assert.deepEqual(buckets.compat['old-x@1.0.0'], ['0.3.1'], '只撤销当前运行时')
  assert.deepEqual(buckets.compat['other@1.0.0'], [RUNTIME], '别的插件的豁免不动')
  const ledger = await readExemptions(dshHome)
  assert.equal(ledger.items['old-x@1.0.0'], undefined)
  assert.ok(ledger.items['other@1.0.0'], '别的台账条目不删')
})

test('setVersionMismatch 失败路径：没有 pluginManager / 授权失败 / 停用失败 → 不记账、不假装成功', async (t) => {
  const { dshHome, profileDir } = await makeProfile(t, { deps: { 'old-x': { manifest: OLD('old-x') } }, bundles: [] })
  const r0 = await setVersionMismatch({ ctx: null, dshHome, profileDir, runtimeVersion: RUNTIME, name: 'old-x', enabled: true })
  assert.equal(r0.ok, false)
  assert.match(r0.error, /setBundleEnabled/)

  const f1 = fakeCtx({ buckets: { compat: {}, bundles: [] }, failExempt: '授权被拒' })
  const r1 = await setVersionMismatch({ ctx: f1.ctx, dshHome, profileDir, runtimeVersion: RUNTIME, name: 'old-x', enabled: true })
  assert.equal(r1.ok, false)
  assert.match(r1.error, /授权被拒/)
  assert.deepEqual((await readExemptions(dshHome)).items, {})
  assert.deepEqual(f1.calls, [['setVersionExemption', 'old-x@1.0.0', RUNTIME, true, true]])

  const f2 = fakeCtx({ buckets: { compat: {}, bundles: [] }, failBundle: 'bundle 在忙' })
  const r2 = await setVersionMismatch({ ctx: f2.ctx, dshHome, profileDir, runtimeVersion: RUNTIME, name: 'old-x', enabled: true })
  assert.equal(r2.ok, false)
  assert.match(r2.error, /bundle 在忙/)
  assert.deepEqual(f2.buckets.compat, {}, '启用失败后把刚授权的豁免撤回去，不留假台账')
  assert.deepEqual((await readExemptions(dshHome)).items, {})
})

test('readActiveExemptions：宿主的 listVersionExemptions 优先，没有就退回读 compatibility.json', async (t) => {
  const { profileDir } = await makeProfile(t, { deps: {}, compat: { 'a@1.0.0': [RUNTIME] } })
  const viaHost = await readActiveExemptions({ pm: { listVersionExemptions: async () => ({ exemptions: { 'b@1.0.0': [RUNTIME] }, warnings: [] }) }, profileDir })
  assert.deepEqual(viaHost, { 'b@1.0.0': [RUNTIME] })
  const viaFile = await readActiveExemptions({ pm: null, profileDir })
  assert.deepEqual(viaFile, { 'a@1.0.0': [RUNTIME] })
})

test('splitExemptionKey：scoped 包从最后一个 @ 拆', () => {
  assert.deepEqual(splitExemptionKey('@caob23/dsh-browser-control@1.0.19'), { name: '@caob23/dsh-browser-control', version: '1.0.19' })
  assert.deepEqual(splitExemptionKey('dsh-our-free-model@2.1.0'), { name: 'dsh-our-free-model', version: '2.1.0' })
  assert.equal(splitExemptionKey('bad'), null)
})

test('findStaleExemptionKeys：已卸载 / 版本变了 / 现在已满足要求 → 过期；仍不满足且还是同版本 → 不动', () => {
  const manifests = {
    'fine-now': { name: 'fine-now', version: '1.0.0', // 但运行时变了，现在满足
    },
    'still-old': OLD('still-old'),
    'changed-ver': NEW('changed-ver'),
  }
  // 用真实 unmetRequirements 当 unmetOf：fine-now 声明 ^0.3.0-rc.4 → RUNTIME 下满足；still-old 不满足
  manifests['fine-now'] = { name: 'fine-now', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh-tools': '^0.3.0-rc.4' } }
  const exemptions = {
    'fine-now@1.0.0': [RUNTIME],
    'still-old@1.0.0': [RUNTIME],
    'changed-ver@1.0.0': [RUNTIME],
    'gone@1.0.0': [RUNTIME],
  }
  const stale = findStaleExemptionKeys({ manifests, exemptions, ledger: null, runtimeVersion: RUNTIME, unmetOf: unmetRequirements })
  const keys = stale.map((s) => s.key).sort()
  assert.deepEqual(keys, ['changed-ver@1.0.0', 'fine-now@1.0.0', 'gone@1.0.0'])
  const by = Object.fromEntries(stale.map((s) => [s.key, s.reason]))
  assert.match(by['gone@1.0.0'], /卸载/)
  assert.match(by['fine-now@1.0.0'], /已满足/)
  assert.match(by['changed-ver@1.0.0'], /变化|变成/)
})

test('revokeStaleExemptions：宿主路径撤销过期豁免、清台账；别的条目不动', async (t) => {
  const { dshHome, profileDir } = await makeProfile(t, {
    deps: {}, compat: { 'stale@1.0.0': [RUNTIME], 'keep@1.0.0': [RUNTIME] },
    ledger: { version: 1, items: { 'stale@1.0.0': { name: 'stale', version: '1.0.0', runtime: RUNTIME, grantedAt: '2026-12-22T00:00:00Z' }, 'keep@1.0.0': { name: 'keep', version: '1.0.0', runtime: RUNTIME, grantedAt: '2026-12-22T00:00:00Z' } } },
  })
  const buckets = { compat: { 'stale@1.0.0': [RUNTIME], 'keep@1.0.0': [RUNTIME] }, bundles: [] }
  const { ctx, pm } = fakeCtx({ buckets })
  const ledger = await readExemptions(dshHome)
  const stale = findStaleExemptionKeys({ manifests: { keep: { name: 'keep', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0' } }, stale: { name: 'stale', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh-tools': '^0.3.0-rc.4' } } }, exemptions: buckets.compat, ledger, runtimeVersion: RUNTIME, unmetOf: unmetRequirements })
  assert.deepEqual(stale.map((s) => s.key), ['stale@1.0.0'])
  const res = await revokeStaleExemptions({ pm, dshHome, profileDir, exemptions: buckets.compat, stale, ledger, now: new Date('2026-12-22T05:00:00Z') })
  assert.deepEqual(res.errors, [])
  assert.deepEqual(res.revoked.map((r) => r.key), ['stale@1.0.0'])
  assert.deepEqual(buckets.compat, { 'keep@1.0.0': [RUNTIME] })
  const after = await readExemptions(dshHome)
  assert.deepEqual(Object.keys(after.items), ['keep@1.0.0'])
})

test('cleanupExpiredExemptions（runCompatPhase 用的入口）：过期键撤销 + 刷新豁免表；无过期键时不动', async (t) => {
  const { dshHome, profileDir } = await makeProfile(t, {
    deps: {}, compat: { 'stale@1.0.0': [RUNTIME], 'keep@1.0.0': [RUNTIME] },
    ledger: { version: 1, items: { 'stale@1.0.0': { name: 'stale', version: '1.0.0', runtime: RUNTIME, grantedAt: '2026-12-22T00:00:00Z' }, 'keep@1.0.0': { name: 'keep', version: '1.0.0', runtime: RUNTIME, grantedAt: '2026-12-22T00:00:00Z' } } },
  })
  const buckets = { compat: { 'stale@1.0.0': [RUNTIME], 'keep@1.0.0': [RUNTIME] }, bundles: [] }
  const { ctx, pm } = fakeCtx({ buckets })
  const ledger = await readExemptions(dshHome)
  const exemptions = buckets.compat
  const manifests = { stale: { name: 'stale', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh-tools': '^0.3.0-rc.4' } }, keep: { name: 'keep', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0' } } }
  const r = await cleanupExpiredExemptions({ pm, dshHome, profileDir, manifests, exemptions, ledger, runtimeVersion: RUNTIME, unmetOf: unmetRequirements, now: new Date('2026-12-22T05:00:00Z') })
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.revoked.map((x) => x.key), ['stale@1.0.0'])
  assert.deepEqual(exemptions, { 'keep@1.0.0': [RUNTIME] }, '宿主刷新后的豁免表就地更新')
  const l2 = await readExemptions(dshHome)
  assert.deepEqual(Object.keys(l2.items), ['keep@1.0.0'])
  // 再跑一次：已无过期键，不再调宿主
  pm.calls.length = 0
  const r2 = await cleanupExpiredExemptions({ pm, dshHome, profileDir, manifests, exemptions, ledger: l2, runtimeVersion: RUNTIME, unmetOf: unmetRequirements })
  assert.deepEqual(r2, { revoked: [], errors: [] })
  assert.deepEqual(pm.calls, [])
})

test('revokeStaleExemptions：宿主不可用时文件级删 key 并留 .bak-guard-* 备份', async (t) => {
  const { dshHome, profileDir } = await makeProfile(t, {
    deps: {}, compat: { 'stale@1.0.0': [RUNTIME], 'keep@1.0.0': [RUNTIME] },
    ledger: { version: 1, items: { 'stale@1.0.0': { name: 'stale', version: '1.0.0', runtime: RUNTIME } } },
  })
  const ledger = await readExemptions(dshHome)
  const res = await revokeStaleExemptions({ pm: null, dshHome, profileDir, exemptions: { 'stale@1.0.0': [RUNTIME] }, stale: [{ key: 'stale@1.0.0' }], ledger, now: new Date('2026-12-22T05:00:00Z') })
  assert.deepEqual(res.errors, [])
  assert.equal(res.revoked.length, 1)
  const compat = JSON.parse(await readFile(path.join(profileDir, 'compatibility.json'), 'utf8'))
  assert.deepEqual(compat, { 'keep@1.0.0': [RUNTIME] })
  const names = await readdir(profileDir)
  assert.ok(names.some((n) => n.startsWith('compatibility.json.bak-guard-')))
  assert.deepEqual((await readExemptions(dshHome)).items, {})
})
