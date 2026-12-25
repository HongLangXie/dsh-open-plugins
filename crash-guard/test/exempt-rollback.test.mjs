// 被临时放行的第三方插件：崩溃后只隔离刚放行的那几个（临时目录，不碰真实 DSH_HOME）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  planQuarantine, quarantineExemptions, readExemptionLedger, exemptionsLedgerPath, bundleNameOf,
  QUARANTINE_WINDOW_MS,
} from '../src/exempt-rollback.js'
import { healOnce } from '../index.js'

const HOUR = 60 * 60 * 1000
const NOW = Date.parse('2026-12-22T04:00:00.000Z')

function ledgerOf(items) {
  return { version: 1, items }
}
function granted(grantedAt, extra = {}) {
  return { name: 'x', version: '1.0.0', runtime: '0.3.0-rc.4', grantedAt: new Date(grantedAt).toISOString(), verdict: 'symbols-ok', ...extra }
}

test('bundleNameOf：scoped 包从最后一个 @ 拆；record.name 优先', () => {
  assert.equal(bundleNameOf('@caob23/dsh-browser-control@1.0.19'), '@caob23/dsh-browser-control')
  assert.equal(bundleNameOf('dsh-our-free-model@2.1.0'), 'dsh-our-free-model')
  assert.equal(bundleNameOf('whatever@1.0.0', { name: 'named' }), 'named')
  assert.equal(bundleNameOf('bad'), null)
})

test('planQuarantine：没有崩溃证据 → 一条都不隔离', () => {
  const ledger = ledgerOf({ 'a@1.0.0': granted(NOW - 10 * 60 * 1000, { name: 'a' }) })
  assert.deepEqual(planQuarantine({ ledger, crashEvidence: false, now: NOW, crashLogMtimes: [NOW - 5 * 60 * 1000] }), [])
})

test('planQuarantine：窗口内放行后崩过才隔离；窗口外一直正常的旧放行不被连坐；日志晚于放行写进理由', () => {
  const ledger = ledgerOf({
    'a@1.0.0': granted(NOW - 30 * HOUR, { name: 'a' }),
    'b@1.0.0': granted(NOW - 2 * HOUR, { name: 'b' }),
  })
  const crashAt = [NOW - 32 * HOUR, NOW - 1 * HOUR]
  const plan = planQuarantine({ ledger, crashEvidence: true, now: NOW, crashLogMtimes: crashAt })
  assert.deepEqual(plan.map((p) => p.name), ['b'])
  assert.match(plan[0].reason, /崩溃日志晚于放行时间/)
})

test('planQuarantine：日志 mtime 不可靠时按窗口归因；窗口外的旧放行不动；已隔离 / extern… 不动', () => {
  const ledger = ledgerOf({
    'recent@1.0.0': granted(NOW - HOUR, { name: 'recent' }),
    'old@1.0.0': granted(NOW - QUARANTINE_WINDOW_MS - HOUR, { name: 'old' }),
    'done@1.0.0': granted(NOW - HOUR, { name: 'done', quarantined: true }),
    'external@1.0.0': granted(NOW - HOUR, { name: 'external', external: true }),
  })
  const plan = planQuarantine({ ledger, crashEvidence: true, now: NOW, crashLogMtimes: [] })
  assert.deepEqual(plan.map((p) => p.name), ['recent'])
  assert.match(plan[0].reason, /仍有崩溃证据/)

  const noStamp = ledgerOf({ 'nostamp@1.0.0': { name: 'nostamp', runtime: '0.3.0-rc.4' } })
  const p2 = planQuarantine({ ledger: noStamp, crashEvidence: true, now: NOW, crashLogMtimes: [NOW - 20 * 60 * 1000] })
  assert.deepEqual(p2.map((p) => p.name), ['nostamp'])
  assert.match(p2[0].reason, /缺时间戳/)
  assert.deepEqual(planQuarantine({ ledger: null, crashEvidence: true, now: NOW }), [])
})

async function makeHome(t, { bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'good-plugin', 'bad-plugin'], deps = null, installed = null, patchBytes = 40000, exemptions = {}, ledger = null, backups = [] } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'crash-exempt-'))
  t.after(async () => { for (let i = 0; i < 4; i++) { try { await rm(home, { recursive: true, force: true }); return } catch (e) { if (e?.code !== 'EPERM' && e?.code !== 'EBUSY') throw e; await new Promise((r) => setTimeout(r, 60)) } } })
  const dir = path.join(home, 'profiles', 'desktop')
  await mkdir(dir, { recursive: true })
  const dependencyNames = deps ?? ['good-plugin', 'bad-plugin']
  const installedNames = installed ?? dependencyNames
  const pkg = {
    name: 'p',
    dependencies: Object.fromEntries(dependencyNames.map((b) => [b, '^1.0.0'])),
    dsh: { profile: { bundles } },
  }
  await writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8')
  const row = '- id: ui-settings\n  name: "@deepseek-ai/dsh-client-ui-settings"\n  config:\n    enabled: false\n'
  await writeFile(path.join(dir, 'cordis.patch.yml'), '# fake\n' + row.repeat(Math.ceil(patchBytes / row.length)), 'utf8')
  for (const b of installedNames) {
    await mkdir(path.join(dir, 'node_modules', ...b.split('/')), { recursive: true })
    await writeFile(path.join(dir, 'node_modules', ...b.split('/'), 'package.json'), JSON.stringify({ name: b, version: '1.0.0' }), 'utf8')
  }
  if (Object.keys(exemptions).length) await writeFile(path.join(dir, 'compatibility.json'), JSON.stringify(exemptions, null, 2), 'utf8')
  if (ledger) {
    await mkdir(path.join(home, 'guard-check'), { recursive: true })
    await writeFile(exemptionsLedgerPath(home), JSON.stringify(ledger, null, 2), 'utf8')
  }
  for (const b of backups) await writeFile(path.join(dir, b.name), b.content ?? JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: b.bundles } } }), 'utf8')
  return { home, dir }
}

function fakeRecorder({ failUnset = null, failDisable = null } = {}) {
  const calls = []
  return {
    calls,
    async setVersionExemption(key, runtime, enabled, acceptRisk) {
      calls.push(['unset', key, runtime, enabled, acceptRisk])
      if (failUnset) return { application: 'failed', error: { code: 'x', message: failUnset } }
      return { application: 'applied', changed: true }
    },
    async setBundleEnabled(name, enabled) {
      calls.push(['bundle', name, enabled])
      if (failDisable) return { application: 'failed', error: { code: 'x', message: failDisable } }
      return { application: 'applied', changed: true }
    },
  }
}
function ctxWith(pm) { return { get: (key) => (key === 'pluginManager' ? pm : undefined) } }

test('quarantineExemptions：走宿主只撤销那一条豁免 + 只停用那一个 bundle + 台账标隔离', async (t) => {
  const ledger = ledgerOf({
    'bad-plugin@1.0.0': granted(NOW - 10 * 60 * 1000, { name: 'bad-plugin', version: '1.0.0' }),
  })
  const { home } = await makeHome(t, { ledger, exemptions: { 'bad-plugin@1.0.0': ['0.3.0-rc.4', '0.3.1'], 'other@1.0.0': ['0.3.0-rc.4'] } })
  const pm = fakeRecorder()
  const plan = planQuarantine({ ledger, crashEvidence: true, now: NOW })
  const done = await quarantineExemptions({ home, profile: 'desktop', pm, plan, now: new Date(NOW) })
  assert.equal(done.errors.length, 0, JSON.stringify(done.errors))
  assert.deepEqual(pm.calls, [
    ['unset', 'bad-plugin@1.0.0', '0.3.0-rc.4', false, true],
    ['bundle', 'bad-plugin', false],
  ])
  assert.match(done.actions[0], /已撤销精确版本豁免/)
  assert.match(done.actions[0], /已停用 bundle bad-plugin/)
  const after = await readExemptionLedger(home)
  assert.equal(after.items['bad-plugin@1.0.0'].quarantined, true)
  assert.equal(after.items['bad-plugin@1.0.0'].quarantineReason, plan[0].reason)
  // 第二次不会再挑出来
  assert.deepEqual(planQuarantine({ ledger: after, crashEvidence: true, now: NOW }), [])
})

test('quarantineExemptions：宿主拒绝时如实报错；文件级兜底只摘该 key 的当前 runtime、只摘该 bundle，并留备份', async (t) => {
  const ledger = ledgerOf({ 'bad-plugin@1.0.0': granted(NOW - 10 * 60 * 1000, { name: 'bad-plugin', version: '1.0.0' }) })
  const { home, dir } = await makeHome(t, { ledger, exemptions: { 'bad-plugin@1.0.0': ['0.3.0-rc.4', '0.3.1'], 'good-plugin@1.0.0': ['0.3.0-rc.4'] } })
  // 1) 有宿主但调用失败：不假装成功
  const failedPm = fakeRecorder({ failUnset: '撤销被拒', failDisable: '停用失败' })
  const plan = planQuarantine({ ledger, crashEvidence: true, now: NOW })
  const r1 = await quarantineExemptions({ home, profile: 'desktop', pm: failedPm, plan, now: new Date(NOW) })
  assert.equal(r1.errors.length, 2)
  assert.equal(r1.quarantined.length, 1)
  const ledger1 = await readExemptionLedger(home)
  assert.equal(ledger1.items['bad-plugin@1.0.0'].quarantined, true)
  assert.match(ledger1.items['bad-plugin@1.0.0'].quarantineError, /撤销被拒/)

  // 2) 没有宿主（全局层 crash-guard 有，但 pluginManager 可能取不到）→ 文件级
  const ledger2 = ledgerOf({ 'bad-plugin@1.0.0': granted(NOW - 10 * 60 * 1000, { name: 'bad-plugin', version: '1.0.0' }) })
  await writeFile(exemptionsLedgerPath(home), JSON.stringify(ledger2, null, 2), 'utf8')
  const r2 = await quarantineExemptions({ home, profile: 'desktop', pm: null, plan, now: new Date(NOW) })
  assert.equal(r2.errors.length, 0, JSON.stringify(r2.errors))
  assert.equal(r2.quarantined.length, 1)
  const compat = JSON.parse(await readFile(path.join(dir, 'compatibility.json'), 'utf8'))
  assert.deepEqual(compat['bad-plugin@1.0.0'], ['0.3.1'], '只摘当前运行时，别的运行时版本不动')
  assert.deepEqual(compat['good-plugin@1.0.0'], ['0.3.0-rc.4'], '别的插件的豁免不动')
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.deepEqual(pkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'good-plugin'])
  const names = await readdir(dir)
  assert.ok(names.some((n) => n.startsWith('compatibility.json.bak-guard-')))
  assert.ok(names.some((n) => n.startsWith('package.json.bak-guard-')))
})

test('healOnce：隔离刚放行的坏插件，其余插件照常恢复；被隔离的名字不进恢复清单', async (t) => {
  const ledger = ledgerOf({ 'bad-plugin@1.0.0': granted(NOW - 10 * 60 * 1000, { name: 'bad-plugin', version: '1.0.0' }) })
  // 现场：崩溃保护把 bundles 摘成只剩官方两个、patch 变小；最新健康备份里本来有 good/bad 两个
  const { home, dir } = await makeHome(t, {
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
    patchBytes: 500,
    ledger,
    exemptions: { 'bad-plugin@1.0.0': ['0.3.0-rc.4'] },
    backups: [
      { name: 'cordis.patch.yml.bak-good-20261222-000001', content: ('# fake\n' + '- id: ui-settings\n  name: "@deepseek-ai/dsh-client-ui-settings"\n  config:\n    enabled: false\n').repeat(1000) },
      { name: 'package.json.bak-good-20261222-000001', bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'good-plugin', 'bad-plugin'] },
    ],
  })
  const pm = fakeRecorder()
  const outcome = await healOnce({ home, profile: 'desktop', ledgerFile: path.join(home, 'crash-guard', 'last.json'), now: NOW, recentCrash: true, ctx: ctxWith(pm) })
  assert.equal(outcome.error, null, JSON.stringify(outcome))
  assert.deepEqual(outcome.quarantine.quarantined, ['bad-plugin@1.0.0'])
  assert.ok(outcome.actions.some((a) => /隔离 bad-plugin@1\.0\.0/.test(a)), JSON.stringify(outcome.actions))
  // 宿主调用顺序：先撤销豁免、再停用坏插件；自愈恢复的 bundles 里包含 good-plugin、不含 bad-plugin
  assert.deepEqual(pm.calls[0], ['unset', 'bad-plugin@1.0.0', '0.3.0-rc.4', false, true])
  assert.deepEqual(pm.calls[1], ['bundle', 'bad-plugin', false])
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.ok(pkg.dsh.profile.bundles.includes('good-plugin'), JSON.stringify(pkg.dsh.profile.bundles))
  assert.ok(!pkg.dsh.profile.bundles.includes('bad-plugin'), JSON.stringify(pkg.dsh.profile.bundles))
  const ledgerAfter = await readExemptionLedger(home)
  assert.equal(ledgerAfter.items['bad-plugin@1.0.0'].quarantined, true)
  assert.equal(ledgerAfter.items['bad-plugin@1.0.0'].quarantineReason !== undefined, true)
})

test('healOnce：没有崩溃证据时不隔离任何放行中的插件', async (t) => {
  const ledger = ledgerOf({ 'bad-plugin@1.0.0': granted(NOW - 5 * 60 * 1000, { name: 'bad-plugin', version: '1.0.0' }) })
  const { home, dir } = await makeHome(t, { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'good-plugin', 'bad-plugin'], ledger })
  const pkgBefore = await readFile(path.join(dir, 'package.json'), 'utf8')
  const pm = fakeRecorder()
  const outcome = await healOnce({ home, profile: 'desktop', ledgerFile: path.join(home, 'crash-guard', 'last.json'), now: NOW, recentCrash: false, ctx: ctxWith(pm) })
  assert.equal(outcome.error, null)
  assert.deepEqual(outcome.quarantine.quarantined, [])
  assert.deepEqual(pm.calls, [])
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), pkgBefore)
  assert.equal((await readExemptionLedger(home)).items['bad-plugin@1.0.0'].quarantined, undefined)
})
