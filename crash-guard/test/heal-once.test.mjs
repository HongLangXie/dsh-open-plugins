/**
 * crash-guard 的**集成**单测：真实文件系统上的写回、幂等、`last.json` 与端到端回归。
 *
 * 每个用例都在 `os.tmpdir()` 里造一个假 `$DSH_HOME`，**不碰**真实 profile。
 * 纯判据（`planHeal` / `pickBestBackup`）在 `heal.test.mjs`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  listPatchBackups,
  pickBestPackageBackup,
  readProfileState,
  restoreBundles,
  restorePatch,
} from '../src/profile.js'
import { healOnce, healAndSnapshot } from '../index.js'
import { GOOD_PREFIX } from '../src/snapshot.js'
import { scheduleSnapshots, SNAPSHOT_INTERVAL_DEFAULT_MS } from '../src/snapshot-schedule.js'

/** Windows 上临时目录可能刚写完还被占用，rm 会抛 EPERM；重试几次再放弃。 */
async function rmWithRetry(dir, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (i + 1)))
    }
  }
  // 最后一次仍失败就吞掉：清理失败不该让用例红（临时目录由系统回收）
}

const MANIFEST = {
  enabled: [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    'dsh-plugin-alpha',
    'dsh-plugin-beta',
  ],
}

/**
 * 造一段**真的是 YAML patch 列表**的文本，长度约 `bytes`。
 *
 * 2026-11-21 之后 `restorePatch` 会验内容，所以 fixture 不能再写 `'y'.repeat(n)`
 * （那正是事故里被误判成 patch 的形状 —— 这里反而要证明它会被拒）。
 */
function patchText(bytes) {
  const head = '# fake patch layer for tests\n'
  const row = '- id: ui-settings\n  name: "@deepseek-ai/dsh-client-ui-settings"\n  config:\n    enabled: false\n'
  let out = head
  while (out.length < bytes) out += row
  return out
}

/** 造一个假 DSH_HOME，返回里面的关键路径。 */
async function makeHome(t, { bundles, patchBytes = 40000, deps, installed, backups = [], packageBackups = [] } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'crash-guard-'))
  t.after(() => rmWithRetry(home))
  const dir = path.join(home, 'profiles', 'desktop')
  await mkdir(dir, { recursive: true })
  const dependencyNames = deps ?? ['dsh-plugin-alpha', 'dsh-plugin-beta']
  // `installed` 默认 = deps 全部真的装上了（真实 profile 的常态）。
  // 传 `installed` 可以造"声明了但没装成"的现场 —— 那正是本次修复要拦的形状。
  const installedNames = installed ?? dependencyNames
  const pkg = {
    name: 'p',
    dependencies: Object.fromEntries(dependencyNames.map((name) => [name, 'link:x'])),
    dsh: { profile: { bundles } },
  }
  const pkgPath = path.join(dir, 'package.json')
  const patchPath = path.join(dir, 'cordis.patch.yml')
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2), 'utf8')
  await writeFile(patchPath, patchText(patchBytes), 'utf8')
  // node_modules 里每个"真的装上了"的包都放一份合法 package.json（含 scoped 包）。
  for (const name of installedNames) {
    const pkgDir = path.join(dir, 'node_modules', ...name.split('/'))
    await mkdir(pkgDir, { recursive: true })
    await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version: '0.0.0' }), 'utf8')
  }
  for (const backup of backups) {
    const content = backup.content ?? patchText(backup.size)
    await writeFile(path.join(dir, backup.name), content, 'utf8')
  }
  for (const backup of packageBackups) {
    await writeFile(path.join(dir, backup.name), JSON.stringify(backup.pkg, null, 2), 'utf8')
  }
  return { home, dir, pkgPath, patchPath }
}

// ---------------------------------------------------------------------------
// 真实文件系统
// ---------------------------------------------------------------------------

test('readProfileState：读出真实 bundles / deps / patch 大小 / 备份', async (t) => {
  const { home } = await makeHome(t, {
    bundles: ['@deepseek-ai/dsh-base'],
    backups: [{ name: 'cordis.patch.yml.bak-1', size: 36000 }],
  })
  const state = await readProfileState({ home, profile: 'desktop' })
  assert.deepEqual(state.bundles, ['@deepseek-ai/dsh-base'])
  assert.deepEqual(state.deps.sort(), ['dsh-plugin-alpha', 'dsh-plugin-beta'])
  assert.ok(state.patch.size >= 40000)
  assert.equal(state.backups.length, 1)
})

test('restoreBundles：只增不删，并留下 .bak-heal-* 备份', async (t) => {
  const { home, pkgPath } = await makeHome(t, { bundles: ['@deepseek-ai/dsh-base'] })
  const state = await readProfileState({ home, profile: 'desktop' })
  const result = await restoreBundles({
    pkgPath,
    pkg: state.pkg,
    wanted: ['@deepseek-ai/dsh-base', 'dsh-plugin-alpha', 'dsh-plugin-beta'],
  })
  assert.equal(result.changed, true)
  assert.deepEqual(result.added, ['dsh-plugin-alpha', 'dsh-plugin-beta'])
  const after = JSON.parse(await readFile(pkgPath, 'utf8'))
  assert.deepEqual(after.dsh.profile.bundles, [
    '@deepseek-ai/dsh-base',
    'dsh-plugin-alpha',
    'dsh-plugin-beta',
  ])
  const names = await readdir(path.dirname(pkgPath))
  assert.ok(names.some((name) => name.startsWith('package.json.bak-heal-')), '写回前必须备份')
})

test('restoreBundles：已经齐全时不写盘', async (t) => {
  const { home, pkgPath } = await makeHome(t, { bundles: ['@deepseek-ai/dsh-base', 'dsh-plugin-alpha'] })
  const before = await stat(pkgPath)
  const state = await readProfileState({ home, profile: 'desktop' })
  const result = await restoreBundles({ pkgPath, pkg: state.pkg, wanted: ['@deepseek-ai/dsh-base', 'dsh-plugin-alpha'] })
  assert.equal(result.changed, false)
  assert.equal((await stat(pkgPath)).mtimeMs, before.mtimeMs)
})

test('restorePatch：从备份恢复，且先备份空壳现状', async (t) => {
  const { home, patchPath } = await makeHome(t, { bundles: MANIFEST.enabled, patchBytes: 661 })
  const result = await restorePatch({ patchPath, backupName: 'cordis.patch.yml.bak-good' }).catch(() => null)
  // 备份文件不存在 → 返回 error 而不是抛
  assert.ok(result === null || result.changed === false)
  const { dir } = { dir: path.dirname(patchPath) }
  await writeFile(path.join(dir, 'cordis.patch.yml.bak-good'), patchText(36000), 'utf8')
  const ok = await restorePatch({ patchPath, backupName: 'cordis.patch.yml.bak-good' })
  assert.equal(ok.changed, true)
  assert.ok((await stat(patchPath)).size >= 36000)
  const names = await readdir(dir)
  assert.ok(names.some((name) => name.startsWith('cordis.patch.yml.bak-heal-')), '覆盖前必须备份现状')
})

// ---------------------------------------------------------------------------
// 2026-11-21 事故回归：把 goat 的状态 JSON 当成 patch 恢复，导致 DSH 打不开
// ---------------------------------------------------------------------------

test('restorePatch：备份是 JSON（不是 YAML 数组）→ 拒绝写盘，profile 保持原样', async (t) => {
  const { home, patchPath } = await makeHome(t, { bundles: MANIFEST.enabled, patchBytes: 40000 })
  const dir = path.dirname(patchPath)
  // 这就是事故里的那个文件：goat 插件的状态 JSON，名字以 cordis.patch.yml. 开头
  const jsonName = 'cordis.patch.yml.commandcode-goat-deadbeef.json'
  await writeFile(
    path.join(dir, jsonName),
    JSON.stringify({ version: 1, plans: {}, notifications: [], alertState: {} }),
    'utf8',
  )
  const before = await stat(patchPath)
  const result = await restorePatch({ patchPath, backupName: jsonName })
  assert.equal(result.changed, false)
  assert.match(result.error, /不是 YAML patch 列表/)
  assert.equal((await stat(patchPath)).mtimeMs, before.mtimeMs, '拒绝写盘时 profile 必须原样不动')
  assert.ok(home)
})

test('listPatchBackups：只认 .bak-*，JSON 状态文件不算备份', async (t) => {
  const { home } = await makeHome(t, {
    bundles: MANIFEST.enabled,
    backups: [
      { name: 'cordis.patch.yml.bak-good', size: 36000 },
      { name: 'cordis.patch.yml.commandcode-goat-deadbeef.json', size: 16000, content: '{"version":1}' },
      { name: 'cordis.patch.yml.sim-full', size: 5000, content: '[]' },
    ],
  })
  const state = await readProfileState({ home, profile: 'desktop' })
  assert.deepEqual(state.backups.map((item) => item.name), ['cordis.patch.yml.bak-good'])
})

test('healOnce：只有 JSON 假备份时，拒绝写 patch 并把原因报出来', async (t) => {
  const { home, patchPath } = await makeHome(t, {
    bundles: ['@deepseek-ai/dsh-base'],
    patchBytes: 661,
    backups: [
      { name: 'cordis.patch.yml.commandcode-goat-deadbeef.json', size: 16000, content: '{"version":1,"plans":{}}' },
    ],
  })
  const before = await stat(patchPath)
  const outcome = await healOnce({
    home,
    profile: 'desktop',
    ledgerFile: path.join(home, 'crash-guard', 'last.json'),
    recentCrash: true,
  })
  assert.equal(outcome.needed, true)
  // 没有可用备份 → 只报告，不写
  assert.ok(outcome.actions.some((line) => /没有可用的 patch 备份/.test(line)), JSON.stringify(outcome.actions))
  assert.equal((await stat(patchPath)).mtimeMs, before.mtimeMs)
})

test('healOnce：没有清单文件时，从 package.json.bak-* 恢复 bundles（2026-11-21 的真 bug）', async (t) => {
  // 事故现场：<DSH_HOME>/crash-guard/manifest.json 不存在 → 只靠清单的话什么都不恢复
  const { home, pkgPath } = await makeHome(t, {
    bundles: ['@deepseek-ai/dsh-base'],
    patchBytes: 661,
    packageBackups: [
      {
        name: 'package.json.bak-crash3-20261121-101738',
        pkg: { dependencies: { 'dsh-plugin-alpha': 'link:x' }, dsh: { profile: { bundles: MANIFEST.enabled } } },
      },
    ],
  })
  const outcome = await healOnce({
    home,
    profile: 'desktop',
    ledgerFile: path.join(home, 'crash-guard', 'last.json'),
    recentCrash: true,
  })
  assert.equal(outcome.needed, true)
  assert.ok(outcome.packageBackup, JSON.stringify(outcome))
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  assert.deepEqual(pkg.dsh.profile.bundles, MANIFEST.enabled)
})

test('pickBestPackageBackup：取 bundle 最多的那份，不是最新的', () => {
  const best = pickBestPackageBackup([
    { name: 'newest-but-stripped', bundles: ['@deepseek-ai/dsh-base'], mtimeMs: 900 },
    { name: 'full', bundles: ['a', 'b', 'c', 'd'], mtimeMs: 100 },
    { name: 'older-full', bundles: ['a', 'b', 'c'], mtimeMs: 200 },
  ])
  assert.equal(best.name, 'full')
  assert.equal(pickBestPackageBackup([]), null)
})

test('healOnce：被摘的 profile → 恢复 bundles 与 patch，并写 last.json', async (t) => {
  const { home, dir, pkgPath, patchPath } = await makeHome(t, {
    bundles: ['@deepseek-ai/dsh-base'],
    patchBytes: 661,
    backups: [{ name: 'cordis.patch.yml.bak-good', size: 36000 }],
  })
  // 运行时清单放在 <DSH_HOME>/crash-guard/manifest.json
  await mkdir(path.join(home, 'crash-guard'), { recursive: true })
  await writeFile(path.join(home, 'crash-guard', 'manifest.json'), JSON.stringify(MANIFEST), 'utf8')

  const outcome = await healOnce({
    home,
    profile: 'desktop',
    ledgerFile: path.join(home, 'crash-guard', 'last.json'),
    recentCrash: true,
  })
  assert.equal(outcome.needed, true)
  assert.equal(outcome.error, null)
  assert.ok(outcome.actions.length >= 2, JSON.stringify(outcome.actions))

  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  assert.ok(pkg.dsh.profile.bundles.includes('dsh-plugin-alpha'))
  assert.ok(pkg.dsh.profile.bundles.includes('dsh-plugin-beta'))
  // patch 必须被换成"那份备份"的内容（>= 请求长度即可，fixture 按整行拼，会略多一点）
  assert.ok((await stat(patchPath)).size >= 36000, 'patch 应恢复到备份的大小')

  const ledger = JSON.parse(await readFile(path.join(home, 'crash-guard', 'last.json'), 'utf8'))
  assert.equal(ledger.needed, true)
  assert.ok(Array.isArray(ledger.actions))
  assert.ok(dir)
})

test('healOnce：deps 里有但 node_modules 里没装成的包 → 不写回 bundles（2026-11-21 事故回归）', async (t) => {
  // 事故形状：link:/file: 源目录被删 → deps 声明还在、node_modules 里解析不到。
  // 自愈若把它写回 bundles，宿主下次启动就会再崩一次。
  const { home, pkgPath } = await makeHome(t, {
    bundles: ['@deepseek-ai/dsh-base'],
    patchBytes: 661,
    deps: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
    installed: ['dsh-plugin-alpha'],
  })
  await mkdir(path.join(home, 'crash-guard'), { recursive: true })
  await writeFile(path.join(home, 'crash-guard', 'manifest.json'), JSON.stringify(MANIFEST), 'utf8')

  const outcome = await healOnce({
    home,
    profile: 'desktop',
    ledgerFile: path.join(home, 'crash-guard', 'last.json'),
    recentCrash: true,
  })
  assert.equal(outcome.needed, true)
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  assert.ok(pkg.dsh.profile.bundles.includes('dsh-plugin-alpha'), '装得出来的包要写回')
  assert.ok(!pkg.dsh.profile.bundles.includes('dsh-plugin-beta'), '装不出来的包不许写回')
})

test('healOnce：健康的 profile → 什么都不写', async (t) => {
  const { home, pkgPath, patchPath } = await makeHome(t, { bundles: MANIFEST.enabled })
  await mkdir(path.join(home, 'crash-guard'), { recursive: true })
  await writeFile(path.join(home, 'crash-guard', 'manifest.json'), JSON.stringify(MANIFEST), 'utf8')
  const pkgBefore = await readFile(pkgPath, 'utf8')
  const patchBefore = await stat(patchPath)

  const outcome = await healOnce({ home, profile: 'desktop', ledgerFile: path.join(home, 'crash-guard', 'last.json') })
  assert.equal(outcome.needed, false)
  assert.deepEqual(outcome.actions, [])
  assert.equal(await readFile(pkgPath, 'utf8'), pkgBefore)
  assert.equal((await stat(patchPath)).mtimeMs, patchBefore.mtimeMs)
})

test('healOnce：没有可用备份时只报告、不合成假配置', async (t) => {
  const { home, patchPath } = await makeHome(t, {
    bundles: ['@deepseek-ai/dsh-base'],
    patchBytes: 661,
    backups: [{ name: 'cordis.patch.yml.bak-shell', size: 600 }],
  })
  await mkdir(path.join(home, 'crash-guard'), { recursive: true })
  await writeFile(path.join(home, 'crash-guard', 'manifest.json'), JSON.stringify(MANIFEST), 'utf8')
  const before = await stat(patchPath)

  const outcome = await healOnce({
    home,
    profile: 'desktop',
    ledgerFile: path.join(home, 'crash-guard', 'last.json'),
    recentCrash: true,
  })
  assert.ok(outcome.actions.some((line) => /没有可用的 patch 备份/.test(line)), JSON.stringify(outcome.actions))
  // 只报告不动手：patch 必须原样（用 mtime 判，不跟 fixture 生成长度较劲）
  assert.equal((await stat(patchPath)).mtimeMs, before.mtimeMs)
})

test('healOnce：上次自愈 5 分钟前 → loopBreak=true，只恢复官方包且不碰 patch', async (t) => {
  const { home, pkgPath, patchPath } = await makeHome(t, {
    bundles: ['@deepseek-ai/dsh-base'],
    patchBytes: 661,
    backups: [{ name: 'cordis.patch.yml.bak-good', size: 36000 }],
  })
  await mkdir(path.join(home, 'crash-guard'), { recursive: true })
  await writeFile(path.join(home, 'crash-guard', 'manifest.json'), JSON.stringify(MANIFEST), 'utf8')
  const now = Date.now()
  const ledgerFile = path.join(home, 'crash-guard', 'last.json')
  await writeFile(
    ledgerFile,
    JSON.stringify({ at: new Date(now - 5 * 60 * 1000).toISOString(), actions: ['bundles +2'] }),
    'utf8',
  )
  const before = await stat(patchPath)

  const outcome = await healOnce({ home, profile: 'desktop', ledgerFile, now, recentCrash: true })
  assert.equal(outcome.loopBreak, true)
  assert.match(outcome.reasons.join(' '), /只恢复官方包/)
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  assert.deepEqual(pkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
  assert.equal((await stat(patchPath)).mtimeMs, before.mtimeMs, '熔断时 patch 不许动')
  const ledger = JSON.parse(await readFile(ledgerFile, 'utf8'))
  assert.equal(ledger.loopBreak, true, 'loopBreak 要落进 last.json，便于事后查证')
})

test('healOnce：没有崩溃证据 → 判为使用者主动关闭，一个字节都不写', async (t) => {
  const { home, pkgPath, patchPath } = await makeHome(t, {
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
    patchBytes: 216,
    backups: [{ name: 'cordis.patch.yml.bak-good', size: 36000 }],
  })
  await mkdir(path.join(home, 'crash-guard'), { recursive: true })
  await writeFile(path.join(home, 'crash-guard', 'manifest.json'), JSON.stringify(MANIFEST), 'utf8')
  const pkgBefore = await readFile(pkgPath, 'utf8')
  const patchBefore = await stat(patchPath)

  const outcome = await healOnce({
    home,
    profile: 'desktop',
    ledgerFile: path.join(home, 'crash-guard', 'last.json'),
    recentCrash: false,
  })
  assert.equal(outcome.needed, false)
  assert.deepEqual(outcome.actions, [])
  assert.match(outcome.reasons.join(' '), /使用者主动关闭，不动/)
  assert.equal(await readFile(pkgPath, 'utf8'), pkgBefore)
  assert.equal((await stat(patchPath)).mtimeMs, patchBefore.mtimeMs)
})

// ---------------------------------------------------------------------------
// 2026-11-21 改进：低频定时快照 + 快照结果落进 last.json
// ---------------------------------------------------------------------------

/** 假 ctx：`effect` 立即执行并记下清理函数（与 Cordis 的语义一致）。 */
function fakeCtx() {
  const disposers = []
  return {
    disposers,
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
  }
}

/** 假定时器：只记录注册/清理，不真的等 30 分钟。 */
function fakeTimers() {
  const calls = []
  return {
    calls,
    setInterval(fn, ms) {
      const timer = { id: calls.length + 1, fn, ms, unref() {} }
      calls.push({ type: 'set', timer })
      return timer
    },
    clearInterval(timer) {
      calls.push({ type: 'clear', timer })
    },
  }
}

test('scheduleSnapshots：snapshotIntervalMs=0 → 不注册定时器', async (t) => {
  const { home } = await makeHome(t, { bundles: MANIFEST.enabled })
  const ctx = fakeCtx()
  const timers = fakeTimers()
  const handle = scheduleSnapshots({
    ctx,
    config: { snapshotIntervalMs: 0 },
    home,
    profile: 'desktop',
    timers,
  })
  assert.equal(handle, null)
  assert.equal(ctx.disposers.length, 0, '0 表示关闭，不许注册 effect')
  assert.equal(timers.calls.length, 0, '0 表示关闭，不许调 setInterval')
})

test('scheduleSnapshots：正数 → 注册定时器，ctx.effect 的清理函数能清掉', async (t) => {
  const { home } = await makeHome(t, { bundles: MANIFEST.enabled })
  const ctx = fakeCtx()
  const timers = fakeTimers()
  const handle = scheduleSnapshots({
    ctx,
    config: { snapshotIntervalMs: 60_000 },
    home,
    profile: 'desktop',
    timers,
  })
  assert.equal(handle.intervalMs, 60_000)
  assert.equal(ctx.disposers.length, 1, '必须用 ctx.effect 注册（可逆）')
  assert.equal(timers.calls[0].type, 'set')
  assert.equal(timers.calls[0].timer.ms, 60_000)
  // 清理函数必须真的 clearInterval 掉同一个 timer
  ctx.disposers[0]()
  assert.equal(timers.calls[1].type, 'clear')
  assert.equal(timers.calls[1].timer, timers.calls[0].timer)
})

test('scheduleSnapshots：不传间隔 → 默认 30 分钟', async (t) => {
  const { home } = await makeHome(t, { bundles: MANIFEST.enabled })
  const ctx = fakeCtx()
  const timers = fakeTimers()
  const handle = scheduleSnapshots({ ctx, config: {}, home, profile: 'desktop', timers })
  assert.equal(handle.intervalMs, SNAPSHOT_INTERVAL_DEFAULT_MS)
  assert.equal(SNAPSHOT_INTERVAL_DEFAULT_MS, 30 * 60 * 1000)
})

test('scheduleSnapshots：配置文件 mtime 变了 → mtime 轮询会触发快照（2026-12-25 补：30 分钟窗口期）', async (t) => {
  const { home, patchPath } = await makeHome(t, { bundles: MANIFEST.enabled })
  const ctx = fakeCtx()
  const calls = []
  const timers = {
    setInterval(fn, ms) {
      const timer = { id: calls.length + 1, fn, ms, unref() {} }
      calls.push({ type: 'set', timer })
      return timer
    },
    clearInterval(timer) {
      calls.push({ type: 'clear', timer })
    },
  }
  let snapCount = 0
  const handle = scheduleSnapshots({
    ctx,
    config: { snapshotIntervalMs: 60_000 },
    home,
    profile: 'desktop',
    timers,
    watchFiles: true,
    snapshot: async () => {
      snapCount += 1
      return { saved: true, reason: 'ok' }
    },
  })
  // 默认 30 分钟定时器 + 新的 2 秒 mtime 轮询 = 两个 effect
  assert.equal(ctx.disposers.length, 2)
  const watchTimer = calls.filter((c) => c.type === 'set').find((c) => c.timer.ms === 2000)
  assert.ok(watchTimer, '应注册 2 秒的 mtime 轮询')
  // 改文件内容 + 更新 mtime，然后手工触发轮询
  await writeFile(patchPath, patchText(41000), 'utf8')
  const { utimes } = await import('node:fs/promises')
  const future = new Date(Date.now() + 5000)
  await utimes(patchPath, future, future)
  // 轮询回调里是 `void tick()`（不等异步完成），所以等一拍再断言
  watchTimer.timer.fn()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(snapCount, 1, 'mtime 变了必须触发快照')
  watchTimer.timer.fn()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(snapCount, 1, 'mtime 没再变就不重复触发')
  for (const dispose of ctx.disposers) dispose()
})

test('scheduleSnapshots：tick 里快照抛错 → 不冒泡，原因落进 last.json', async (t) => {
  const { home } = await makeHome(t, { bundles: MANIFEST.enabled })
  const ledgerFile = path.join(home, 'crash-guard', 'last.json')
  const ctx = fakeCtx()
  const timers = fakeTimers()
  const handle = scheduleSnapshots({
    ctx,
    config: { snapshotIntervalMs: 60_000 },
    home,
    profile: 'desktop',
    ledgerFile,
    timers,
    snapshot: async () => {
      throw new Error('boom')
    },
  })
  // 不 reject 就是"回调没把异常冒到宿主"
  const result = await handle.tick()
  assert.equal(result.saved, false)
  assert.match(result.reason, /boom/)
  const ledger = JSON.parse(await readFile(ledgerFile, 'utf8'))
  assert.equal(ledger.snapshot.saved, false, '失败也要在 last.json 里留一笔')
  assert.match(ledger.snapshot.reason, /boom/)
})

test('scheduleSnapshots：没有 profile 的 patch → 这一轮跳过，不写 last.json', async (t) => {
  // 子智能体 / 无 profile 环境：连 profiles/<名> 目录都没有
  const home = await mkdtemp(path.join(os.tmpdir(), 'crash-guard-bare-'))
  t.after(() => rmWithRetry(home))
  const ledgerFile = path.join(home, 'crash-guard', 'last.json')
  const ctx = fakeCtx()
  const timers = fakeTimers()
  const handle = scheduleSnapshots({
    ctx,
    config: { snapshotIntervalMs: 60_000 },
    home,
    profile: 'desktop',
    ledgerFile,
    timers,
  })
  assert.equal(await handle.tick(), null)
  await assert.rejects(readFile(ledgerFile), '跳过时不该制造空台账')
})

test('healAndSnapshot：快照结果写进 last.json 的 snapshot 字段', async (t) => {
  const { home } = await makeHome(t, { bundles: MANIFEST.enabled })
  const ledgerFile = path.join(home, 'crash-guard', 'last.json')
  const outcome = await healAndSnapshot({ home, profile: 'desktop', ledgerFile })
  assert.equal(outcome.error, null)
  assert.equal(outcome.snapshot.saved, true)
  assert.ok(outcome.snapshot.name.startsWith(GOOD_PREFIX), outcome.snapshot.name)

  const ledger = JSON.parse(await readFile(ledgerFile, 'utf8'))
  assert.ok(ledger.at, '自愈结论本身要保留')
  assert.equal(ledger.snapshot.saved, true)
  assert.equal(ledger.snapshot.name, outcome.snapshot.name)
  assert.equal(ledger.snapshot.entries, outcome.snapshot.entries)

  // 再跑一次：内容没变 → 去重，但 last.json 里仍要能看出"为什么没存"
  const again = await healAndSnapshot({ home, profile: 'desktop', ledgerFile })
  assert.equal(again.snapshot.saved, false)
  assert.match(again.snapshot.reason, /内容与最新快照相同/)
  const ledger2 = JSON.parse(await readFile(ledgerFile, 'utf8'))
  assert.equal(ledger2.snapshot.saved, false)
  assert.match(ledger2.snapshot.reason, /内容与最新快照相同/)
})
