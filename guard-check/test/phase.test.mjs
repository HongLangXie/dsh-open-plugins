// phase.js: pin / pick / render, plus the post-check phase end to end with a fake host and a
// fake npm registry. No network, no real session, no real DSH_HOME.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { runUpdatePhase, pinHostVersions, pickReplacementWorkspace, renderSection } from '../src/phase.js'
import { readActions } from '../src/actions.js'
import { fakeCtx, fakePluginManager, fakeSessionController, npmDoc, npmRegistryFetch } from './fake-host.mjs'

const NOW = new Date('2026-11-12T10:00:00Z')
const SILENT = '2026-10-13T10:00:00Z' // 恰好 30 天前
const BROKEN = { ok: false, structural: true, problems: ['入口 index.js 不存在'] }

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

async function makeRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'guard-phase-'))
  t.after(() => rmWithRetry(root))
  return root
}

/** profileDir/node_modules/<name>/package.json, so installedVersion() sees a real version. */
async function profileWith(root, versions) {
  const profileDir = path.join(root, 'profile')
  for (const [name, version] of Object.entries(versions)) {
    const dir = path.join(profileDir, 'node_modules', ...name.split('/'))
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version }), 'utf8')
  }
  await mkdir(profileDir, { recursive: true })
  return profileDir
}

function builtWith(names, health = {}) {
  return {
    text: '',
    problems: [],
    health,
    deps: names.map((name) => ({ name, spec: '^1.0.0' })),
    observations: {},
    baseline: {},
  }
}

test('pinHostVersions：宿主版本比 npm latest 低 → latestVersion 改成宿主那个，outdated 重算', async () => {
  const rows = [{ name: 'pkg', kind: 'npm', installedVersion: '1.0.5', latestVersion: '2.0.0', outdated: true }]
  const pm = fakePluginManager({
    listVersions: () => ({ status: 'listed', registry: 'https://registry.example', versions: [{ version: '1.0.5' }] }),
  })
  await pinHostVersions({ pm, rows })

  assert.equal(rows[0].latestVersion, '1.0.5')
  assert.equal(rows[0].npmLatest, '2.0.0')
  assert.equal(rows[0].outdated, false)
  assert.equal(rows[0].hostChecked, true)
  assert.equal(pm.of('listVersions').length, 1)
})

test('pinHostVersions：宿主拒绝 → 不覆盖 npm 版本，只记 hostRefusal', async () => {
  const rows = [{ name: 'pkg', kind: 'npm', installedVersion: '1.0.0', latestVersion: '2.0.0', outdated: true }]
  const pm = fakePluginManager({ listVersions: () => ({ status: 'refused', reason: '没有既可用又兼容当前 DSH 的新版本' }) })
  await pinHostVersions({ pm, rows })

  assert.equal(rows[0].latestVersion, '2.0.0')
  assert.equal(rows[0].outdated, true)
  assert.match(rows[0].hostRefusal, /兼容/)
  assert.equal(rows[0].hostChecked, undefined)
})

test('pinHostVersions：没有宿主 / 不是 npm / 本来就最新 —— 都不查宿主', async () => {
  const pm = fakePluginManager()
  const rows = [
    { name: 'github-one', kind: 'github', installedVersion: '1.0.0', latestVersion: '2.0.0', outdated: true },
    { name: 'current', kind: 'npm', installedVersion: '1.0.0', latestVersion: '1.0.0', outdated: false },
  ]
  assert.equal(await pinHostVersions({ pm: null, rows }), rows)
  assert.equal(await pinHostVersions({ pm, rows }), rows)
  assert.equal(pm.of('listVersions').length, 0)
})

test('pickReplacementWorkspace：优先精确路径（大小写与分隔符不敏感），否则含仓库名的，最后第一个', () => {
  const items = [
    { path: 'D:\\work\\other', title: 'other' },
    { path: 'D:\\DeepSeekHarness-plug-in\\deep-seek-harness-plug-in', title: 'repo' },
  ]
  assert.equal(
    pickReplacementWorkspace(items, 'd:/deepseekharness-plug-in/DEEP-SEEK-HARNESS-PLUG-IN').title,
    'repo',
  )

  const found = [{ path: 'C:\\tmp\\a' }, { path: 'C:\\x\\Deep-Seek-Harness-Plug-In' }]
  assert.equal(pickReplacementWorkspace(found).path, 'C:\\x\\Deep-Seek-Harness-Plug-In')

  const fallback = [{ path: 'C:\\tmp\\a' }, { path: 'C:\\tmp\\b' }]
  assert.equal(pickReplacementWorkspace(fallback), fallback[0])
  assert.equal(pickReplacementWorkspace([], 'D:/x'), null)
  assert.equal(pickReplacementWorkspace(null), null)
})

test('renderSection：已更新 / 失败 / 自建 / 未动手四类都出现在报告里', () => {
  const rows = [
    { name: 'alpha', kind: 'npm', installedVersion: '1.0.0', latestVersion: '1.1.0', daysSincePublish: 2, outdated: true },
    { name: 'mine', kind: 'own-local', installedVersion: '0.1.0', latestVersion: null, daysSincePublish: null, outdated: false },
  ]
  const text = renderSection({
    rows,
    plans: [{ name: 'alpha', action: 'update', version: '1.1.0' }],
    applied: [{ name: 'alpha', from: '1.0.0', to: '1.1.0', review: { files: 12, newHosts: ['api.example.com'] } }],
    failed: [{ name: 'beta', stage: 'install', error: 'pnpm exited 1' }],
    replaced: [{ name: 'gamma', sessionId: 's-7', workspace: '仓库' }],
    skipped: [{ name: 'delta', reason: '许可证闸门未过：许可证 GPL-3.0 是传染性的' }],
  })

  assert.match(text, /上游比对：2 个第三方包，1 个有新版，0 个查不到上游/)
  assert.match(text, /alpha/)
  assert.match(text, /→ 更新到 1\.1\.0/)
  assert.match(text, /已自动更新 1 个/)
  assert.match(text, /更新失败 1 个/)
  assert.match(text, /beta：install：pnpm exited 1/)
  assert.match(text, /已起自建会话 1 个/)
  assert.match(text, /gamma（会话 s-7，工作区 仓库）/)
  assert.match(text, /未动手 1 个/)
  assert.match(text, /delta：许可证闸门未过/)
  assert.match(text, /预审不过不装/)
  assert.ok(!text.includes('mine'), '自己的插件不参与上游比对，不该出现在逐行清单里')
})

test('runUpdatePhase：两个开关都关 → 空结果，不取宿主服务、不联网', async (t) => {
  const root = await makeRoot(t)
  let fetched = 0
  const result = await runUpdatePhase({
    ctx: { get() { throw new Error('不该取宿主服务') } },
    dshHome: path.join(root, 'home'),
    profileDir: path.join(root, 'profile'),
    built: builtWith(['pkg']),
    settings: { autoUpdate: false, autoReplace: false },
    now: NOW,
    fetchImpl: async () => {
      fetched += 1
      throw new Error('不该联网')
    },
  })
  assert.deepEqual(result, { text: '', applied: [], failed: [], replaced: [], skipped: [], rows: [] })
  assert.equal(fetched, 0)
})

test('runUpdatePhase：autoUpdate 开着但包超出 updateScope → 归入 skipped，不下发 updateBundle', async (t) => {
  const root = await makeRoot(t)
  const profileDir = await profileWith(root, { pkg: '1.0.0' })
  const fetchImpl = npmRegistryFetch({ pkg: npmDoc('pkg', { latest: '1.1.0', publishedAt: SILENT, license: 'MIT' }) })
  // 宿主“能列出新版本”，这样才轮到 updateScope 判据说话（宿主拒绝会提前短路成 report）
  const pm = fakePluginManager({ listVersions: () => ({ status: 'listed', registry: 'https://registry.example', versions: [{ version: '1.1.0' }] }) })

  const result = await runUpdatePhase({
    ctx: fakeCtx({ pluginManager: pm }),
    dshHome: path.join(root, 'home'),
    profileDir,
    built: builtWith(['pkg']),
    settings: { autoUpdate: true, autoReplace: false, updateScope: 'patch' },
    now: NOW,
    fetchImpl,
  })

  assert.equal(result.applied.length, 0)
  assert.equal(result.failed.length, 0)
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].name, 'pkg')
  assert.match(result.skipped[0].reason, /超出允许范围/)
  assert.equal(pm.of('updateBundle').length, 0)
  assert.equal(pm.of('removeBundle').length, 0)
  assert.ok(fetchImpl.calls.length >= 1)
})

test('runUpdatePhase：坏包 + 上游 30 天没发布 + MIT → 起自建会话，prompt 带事实与许可证结论', async (t) => {
  const root = await makeRoot(t)
  const profileDir = await profileWith(root, { 'dsh-broken': '1.0.0' })
  const fetchImpl = npmRegistryFetch({
    'dsh-broken': npmDoc('dsh-broken', { latest: '1.0.0', publishedAt: SILENT, license: 'MIT' }),
  })
  const controller = fakeSessionController()
  const home = path.join(root, 'home')

  const result = await runUpdatePhase({
    ctx: fakeCtx({ sessionController: controller }),
    dshHome: home,
    profileDir,
    built: builtWith(['dsh-broken'], { 'dsh-broken': BROKEN }),
    settings: { autoUpdate: false, autoReplace: true },
    now: NOW,
    workspaces: [{ workspaceId: 'ws-1', path: 'D:/repo/deep-seek-harness-plug-in', title: '仓库' }],
    fetchImpl,
  })

  assert.equal(controller.calls.create.length, 1)
  assert.equal(controller.calls.create[0].workspaceId, 'ws-1')
  assert.equal(controller.calls.prompt.length, 1)
  const prompt = controller.calls.prompt[0].input.content[0].text
  assert.match(prompt, /dsh-broken/)
  assert.match(prompt, /https:\/\/www\.npmjs\.com\/package\/dsh-broken/)
  assert.match(prompt, /许可证：MIT/)
  assert.match(prompt, /允许 vendor/)
  assert.match(prompt, /入口 index\.js 不存在/)
  assert.match(prompt, /30 天前/)

  assert.equal(result.replaced.length, 1)
  assert.equal(result.replaced[0].name, 'dsh-broken')
  assert.equal(result.replaced[0].sessionId, 's1')
  assert.equal(result.failed.length, 0)
  assert.match(result.text, /已起自建会话 1 个/)

  // 账本写进了临时 DSH_HOME：下一轮知道这个包刚被处置过。
  const ledger = await readActions(home)
  assert.equal(ledger.packages['dsh-broken'].lastAction, 'replace')
  assert.equal(ledger.packages['dsh-broken'].lastResult, 'ok')
  assert.ok(ledger.packages['dsh-broken'].replacedAt)
})

test('runUpdatePhase：许可证 GPL-3.0 → 不起会话，skipped 里写明传染性', async (t) => {
  const root = await makeRoot(t)
  const profileDir = await profileWith(root, { 'dsh-gpl': '1.0.0' })
  const fetchImpl = npmRegistryFetch({
    'dsh-gpl': npmDoc('dsh-gpl', { latest: '1.0.0', publishedAt: SILENT, license: 'GPL-3.0' }),
  })
  const controller = fakeSessionController()

  const result = await runUpdatePhase({
    ctx: fakeCtx({ sessionController: controller }),
    dshHome: path.join(root, 'home'),
    profileDir,
    built: builtWith(['dsh-gpl'], { 'dsh-gpl': BROKEN }),
    settings: { autoUpdate: false, autoReplace: true },
    now: NOW,
    workspaces: [{ workspaceId: 'ws-1', path: 'D:/repo/deep-seek-harness-plug-in' }],
    fetchImpl,
  })

  assert.equal(controller.calls.create.length, 0)
  assert.equal(controller.calls.prompt.length, 0)
  assert.equal(result.replaced.length, 0)
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].name, 'dsh-gpl')
  assert.match(result.skipped[0].reason, /传染性/)
})

test('runUpdatePhase：maxUpdates 生效 —— 第二个包因名额归入 skipped', async (t) => {
  const root = await makeRoot(t)
  const profileDir = await profileWith(root, { alpha: '1.0.0', beta: '1.0.0' })
  const fetchImpl = npmRegistryFetch({
    alpha: npmDoc('alpha', { latest: '1.0.5', publishedAt: SILENT }),
    beta: npmDoc('beta', { latest: '1.0.5', publishedAt: SILENT }),
  })
  // 宿主可列出 1.0.5，才轮得到"每轮名额"这条判据
  const pm = fakePluginManager({ listVersions: () => ({ status: 'listed', registry: 'https://registry.example', versions: [{ version: '1.0.5' }] }) })

  const result = await runUpdatePhase({
    ctx: fakeCtx({ pluginManager: pm }),
    dshHome: path.join(root, 'home'),
    profileDir,
    built: builtWith(['alpha', 'beta']),
    settings: { autoUpdate: true, autoReplace: false, maxUpdates: 1 },
    now: NOW,
    fetchImpl,
  })

  assert.equal(result.applied.length, 0)
  assert.equal(result.failed.length, 1)
  assert.equal(result.failed[0].name, 'alpha')
  assert.equal(result.failed[0].stage, 'download') // 假 registry 没有真 tarball：预审就停了
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].name, 'beta')
  assert.match(result.skipped[0].reason, /名额/)
  assert.equal(pm.of('updateBundle').length, 0)
  assert.ok(fetchImpl.calls.some((url) => url.endsWith('/alpha/1.0.5')))
})

test('runUpdatePhase：maxReplacements 生效 —— 只起一个会话，第二个包记名额已满', async (t) => {
  const root = await makeRoot(t)
  const profileDir = await profileWith(root, { alpha: '1.0.0', beta: '1.0.0' })
  const fetchImpl = npmRegistryFetch({
    alpha: npmDoc('alpha', { latest: '1.0.0', publishedAt: SILENT, license: 'MIT' }),
    beta: npmDoc('beta', { latest: '1.0.0', publishedAt: SILENT, license: 'MIT' }),
  })
  const controller = fakeSessionController()

  const result = await runUpdatePhase({
    ctx: fakeCtx({ sessionController: controller }),
    dshHome: path.join(root, 'home'),
    profileDir,
    built: builtWith(['alpha', 'beta'], { alpha: BROKEN, beta: BROKEN }),
    settings: { autoUpdate: false, autoReplace: true, maxReplacements: 1 },
    now: NOW,
    workspaces: [{ workspaceId: 'ws-1', path: 'D:/repo/deep-seek-harness-plug-in' }],
    fetchImpl,
  })

  assert.equal(controller.calls.create.length, 1)
  assert.equal(result.replaced.length, 1)
  assert.equal(result.replaced[0].name, 'alpha')
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].name, 'beta')
  assert.match(result.skipped[0].reason, /名额/)
})

test('runUpdatePhase：上游全部失败也不抛，返回结构完整的对象', async (t) => {
  const root = await makeRoot(t)
  const profileDir = await profileWith(root, { pkg: '1.0.0' })
  const result = await runUpdatePhase({
    ctx: fakeCtx({ pluginManager: fakePluginManager() }),
    dshHome: path.join(root, 'home'),
    profileDir,
    built: builtWith(['pkg']),
    settings: { autoUpdate: true, autoReplace: true },
    now: NOW,
    fetchImpl: async () => {
      throw new Error('ENOTFOUND')
    },
  })

  assert.equal(typeof result.text, 'string')
  for (const key of ['applied', 'failed', 'replaced', 'skipped', 'rows']) {
    assert.ok(Array.isArray(result[key]), `${key} 应该是数组`)
  }
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0].error, 'ENOTFOUND')
  assert.equal(result.replaced.length, 0)
  assert.equal(result.applied.length, 0)
  assert.match(result.text, /查不到上游/)
})
