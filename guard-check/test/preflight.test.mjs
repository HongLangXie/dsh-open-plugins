// DSH 更新前预检（preflight.js）：版本门槛判据复刻宿主、启用/关闭分组、目标版本解析、只读。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { preflightUpdate, hostRequirements, validVersion, readUpdateFeed, latestDesktopVersion } from '../src/preflight.js'
import { createPanelService } from '../src/panel.js'
import { satisfies } from '../src/compat.js'

test('validVersion：严格 semver（不接受前导 v / 残缺版本）', () => {
  assert.equal(validVersion('0.3.0-rc.4'), true)
  assert.equal(validVersion('1.2.3'), true)
  assert.equal(validVersion('v1.2.3'), false)
  assert.equal(validVersion('0.3'), false)
  assert.equal(validVersion('不是版本'), false)
  assert.equal(validVersion(null), false)
})

test('satisfies：与宿主 semver.satisfies(..., {includePrerelease:true}) 对齐的关键向量', () => {
  // 下面每条期望值都来自随宿主发布的 semver 7.8.6 的实跑结果（includePrerelease: true）。
  const cases = [
    ['0.3.0-rc.4', '^0.3.0', false],
    ['0.3.0-rc.4', '^0.3', true],
    ['0.3.0-rc.4', '>= 0.3.0-rc.1 < 0.4.0', true],
    ['0.3.0-rc.4', '>=0.3.0', false],
    ['0.4.0-rc.1', '>=0.3.0 <0.4.0', true],
    ['0.4.0', '>=0.3.0 <0.4.0', false],
    ['1.2.3-rc.1', '~1.2.3', false],
    ['1.2.3-rc.1', '^1.2.3', false],
    ['1.3.0-rc.1', '>1.2', true],
    ['1.1.0', '<=1.2', true],
    ['1.2.0-rc.1', '<=1.2', true],
    ['2.0.0-rc.1', '^1.2.3', false],
    ['0.0.4-rc.1', '^0.0.3', false],
    ['1.2.3', '1.2.3 - 2.0.0', true],
    ['1.2.3', '1.2 - 2.0', true],
    ['1.2.3', '~>1.2.0', true],
    ['1.2.3', '^1.0.0 ||', true],
    ['1.2.3', 'v1.2.3', true],
    ['1.2.3', '=v1.2.3', true],
    ['1.2.3', '*', true],
    ['1.2.3', 'x', true],
    ['1.2.3', 'bad', false],
    ['1.2.3', '', false],
  ]
  for (const [version, range, want] of cases) {
    assert.equal(satisfies(version, range), want, `${version} 对 ${JSON.stringify(range)} 应为 ${want}`)
  }
})

test('hostRequirements：engines.dsh 单独决定、peer 只认 dsh 系、workspace 引用按目标版本、坏 manifest 如实报错', () => {
  const target = '0.4.0-rc.1'
  const id = { name: 'p', version: '1.0.0' }
  assert.deepEqual(hostRequirements({ ...id, peerDependencies: { '@deepseek-ai/dsh-tools': '>=0.3.0-rc.1 <0.5.0-0' } }, target), { unmet: {} })
  assert.deepEqual(
    hostRequirements({ ...id, peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0-rc.1', react: '^19.0.0' } }, target),
    { unmet: { '@deepseek-ai/dsh-tools': '^0.2.0-rc.1' } },
  )
  // engines.dsh 在就忽略 peer
  assert.deepEqual(hostRequirements({ ...id, engines: { dsh: '^0.2.0' }, peerDependencies: { '@deepseek-ai/dsh-tools': '^0.4.0-rc.1' } }, target), { unmet: { 'engines.dsh': '^0.2.0' } })
  // workspace:* 对任意目标都算满足
  assert.deepEqual(hostRequirements({ ...id, peerDependencies: { '@deepseek-ai/dsh-tools': 'workspace:^' } }, target), { unmet: {} })
  // 空声明的 peer 按宿主口径算不满足
  assert.deepEqual(hostRequirements({ ...id, peerDependencies: { '@deepseek-ai/dsh-tools': '' } }, target), { unmet: { '@deepseek-ai/dsh-tools': '' } })
  // 非 dsh 系 peer 不看，即使类型不对也不归它管（该条非字符串但名字不是 dsh 系：宿主也会抛）
  const err1 = hostRequirements({ engines: [] }, target)
  assert.match(err1.error, /engines must be an object/)
  const err2 = hostRequirements({ peerDependencies: { '@deepseek-ai/dsh-tools': 1 } }, target)
  assert.match(err2.error, /must be a string/)
  const err3 = hostRequirements({ engines: { dsh: 1 } }, target)
  assert.match(err3.error, /engines\.dsh must be a string/)
  // 版本门槛不满足时必须带 identity
  const err4 = hostRequirements({ engines: { dsh: '^0.2.0' } }, target)
  assert.match(err4.error, /manifest name must be a non-empty string/)
  assert.match(hostRequirements({}, 'not-semver').error, /Invalid dsh runtime version/)
})

async function makeProfile(t, { deps = {}, bundles = [] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'guard-preflight-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const profileDir = path.join(root, 'profile')
  await mkdir(path.join(profileDir, 'node_modules'), { recursive: true })
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'p',
    dependencies: Object.fromEntries(Object.entries(deps).map(([name, d]) => [name, d.spec ?? '1.0.0'])),
    dsh: { profile: { bundles } },
  }), 'utf8')
  for (const [name, d] of Object.entries(deps)) {
    if (d.manifest === null) continue
    const dir = path.join(profileDir, 'node_modules', ...name.split('/'))
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify(d.manifest), 'utf8')
  }
  return { profileDir }
}

test('preflightUpdate：按目标版本列出风险，区分已启用/已关闭，指出 link 可适配与坏 manifest', async (t) => {
  const link = (dir) => `link:${dir.replace(/\\/g, '/')}`
  const { profileDir } = await makeProfile(t, {
    bundles: ['old-enabled', 'mine-link', 'mine-engine', 'already-broken', 'fine', 'bad-shape'],
    deps: {
      'old-enabled': { manifest: { name: 'old-enabled', version: '1.0.0', engines: { dsh: '^0.3.0-rc.4' } } },
      'disabled-old': { manifest: { name: 'disabled-old', version: '2.0.0', peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0' } } },
      'mine-link': { spec: link('D:/repo/mine-link'), manifest: { name: 'mine-link', version: '3.0.0', peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0-rc.1' } } },
      'mine-engine': { spec: link('D:/repo/mine-engine'), manifest: { name: 'mine-engine', version: '1.0.0', engines: { dsh: '^0.2.0' } } },
      'already-broken': { manifest: { name: 'already-broken', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh-tools': '^0.1.0' } } },
      'fine': { manifest: { name: 'fine', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh-tools': '>=0.3.0-rc.1 <0.5.0-0' } } },
      'bad-shape': { manifest: { name: 'bad-shape', version: '1.0.0', engines: [] } },
      'missing-manifest': { manifest: null },
      '@deepseek-ai/dsh-base': { manifest: { name: '@deepseek-ai/dsh-base', version: '0.4.0-rc.1' } },
    },
  })
  const res = await preflightUpdate({ profileDir, targetVersion: '0.4.0-rc.1', currentVersion: '0.3.0-rc.4' })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.targetVersion, '0.4.0-rc.1')
  assert.equal(res.currentVersion, '0.3.0-rc.4')
  assert.equal(res.feed.checked, false)
  const by = Object.fromEntries(res.rows.map((r) => [r.name, r]))
  // 版本符合的 fine 不出现在风险列表里；没有 deps 的内置 bundle 也不看
  assert.equal(by.fine, undefined)
  assert.equal(by['@deepseek-ai/dsh-base'], undefined)
  assert.equal(by['old-enabled'].enabled, true)
  assert.equal(by['old-enabled'].fix, 'none')
  assert.deepEqual(by['old-enabled'].unmet, { 'engines.dsh': '^0.3.0-rc.4' })
  assert.equal(by['mine-link'].fix, 'adapt')
  assert.equal(by['mine-engine'].fix, 'none', 'engines.dsh 是作者意图，不自动改')
  assert.equal(by['already-broken'].currentlyUnmet, true)
  assert.equal(by['old-enabled'].currentlyUnmet, false)
  assert.equal(by['disabled-old'].enabled, false)
  assert.equal(by['bad-shape'].problem, 'invalid-manifest')
  assert.match(by['bad-shape'].message, /engines must be an object/)
  assert.equal(by['missing-manifest'].enabled, false)
  assert.equal(by['missing-manifest'].problem, 'manifest')
  // 已启用的排在已关闭前面
  const firstDisabled = res.rows.findIndex((r) => !r.enabled)
  assert.ok(firstDisabled > 0)
  assert.ok(res.rows.slice(0, firstDisabled).every((r) => r.enabled))
  assert.ok(res.rows.slice(firstDisabled).every((r) => !r.enabled))
  assert.deepEqual(res.counts, { enabled: 5, disabled: 2, installed: 9 })
})

test('preflightUpdate：坏版本 / 缺 profile 都是明确失败；没给当前版本时不猜 currentlyUnmet', async (t) => {
  const { profileDir } = await makeProfile(t, { deps: { 'old-x': { manifest: { name: 'old-x', version: '1.0.0', engines: { dsh: '^0.2.0' } } } } })
  const bad = await preflightUpdate({ profileDir, targetVersion: 'v0.4.0' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'bad-version')
  const noProfile = await preflightUpdate({ profileDir: path.join(profileDir, 'nope'), targetVersion: '0.4.0' })
  assert.equal(noProfile.ok, false)
  assert.equal(noProfile.code, 'no-profile')
  const none = await preflightUpdate({ profileDir })
  assert.equal(none.ok, false)
  assert.equal(none.code, 'target-unknown')
  const res = await preflightUpdate({ profileDir, targetVersion: '0.4.0' })
  assert.equal(res.ok, true)
  assert.equal(res.currentVersion, null)
  assert.equal(res.rows[0].currentlyUnmet, false)
})

test('preflightUpdate：目标版本取「更新提示版本」与 feed 最新版里较高的那个；feed 失败不挡已知提示', async (t) => {
  const { profileDir } = await makeProfile(t, { deps: {} })
  const feed = (version) => async () => ({ ok: true, status: 200, text: async () => `version: ${version}\nfiles: []\n` })
  // 提示是旧版、feed 更新 → 用 feed
  const r1 = await preflightUpdate({ profileDir, targetVersion: '0.3.0', channel: 'stable', feedOptions: { env: { DSH_DESKTOP_APP_UPDATE_YML: '' }, execPath: '', resourcesPath: '', asarPath: null, fetchFn: feed('0.4.0') } })
  // 上面没有可读的 app-update.yml → feed 失败，退回提示版本
  assert.equal(r1.ok, true)
  assert.equal(r1.targetVersion, '0.3.0')
  assert.equal(r1.feed.checked, true)
  assert.match(r1.feed.error, /app-update\.yml/)
  // feed 可用：直接验证 latestDesktopVersion 与较高者逻辑
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'guard-feed-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const yml = path.join(tmp, 'app-update.yml')
  await writeFile(yml, 'provider: generic\nurl: https://example.invalid/dsh/win-x64/\nchannel: stable\n', 'utf8')
  const feedOptions = { env: { DSH_DESKTOP_APP_UPDATE_YML: yml }, fetchFn: feed('0.4.0') }
  const r2 = await preflightUpdate({ profileDir, targetVersion: '0.3.0', channel: 'stable', feedOptions })
  assert.equal(r2.ok, true)
  assert.equal(r2.targetVersion, '0.4.0')
  assert.equal(r2.feed.version, '0.4.0')
  const r3 = await preflightUpdate({ profileDir, targetVersion: '0.5.0-rc.1', channel: 'stable', feedOptions })
  assert.equal(r3.targetVersion, '0.5.0-rc.1', '提示比 feed 新时保留提示版本')
  const r4 = await preflightUpdate({ profileDir, targetVersion: '', channel: 'develop', feedOptions })
  assert.equal(r4.ok, true)
  assert.equal(r4.targetVersion, '0.4.0')
  const r5 = await preflightUpdate({ profileDir, targetVersion: '', channel: 'stable', feedOptions: { env: { DSH_DESKTOP_APP_UPDATE_YML: yml }, fetchFn: async () => ({ ok: false, status: 503 }) } })
  assert.equal(r5.ok, false)
  assert.equal(r5.code, 'target-unknown')
  assert.match(r5.error, /HTTP 503/)
})

test('latestDesktopVersion：请求 <url>/<channel>.yml，带通道/平台/版本头；HTTP 错或没版本都如实失败', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'guard-feed-'))
  try {
    const yml = path.join(tmp, 'app-update.yml')
    await writeFile(yml, 'provider: generic\nurl: https://feed.example/base/\nchannel: stable\n', 'utf8')
    const feed = readUpdateFeed({ env: { DSH_DESKTOP_APP_UPDATE_YML: yml } })
    assert.deepEqual({ url: feed.url, defaultChannel: feed.defaultChannel }, { url: 'https://feed.example/base/', defaultChannel: 'stable' })
    assert.equal(readUpdateFeed({ env: {}, execPath: 'Z:/nope/nope.exe', resourcesPath: '', asarPath: null }), null)

    const calls = []
    const fetchFn = async (url, init) => {
      calls.push({ url, headers: init.headers })
      return { ok: true, status: 200, text: async () => "version: '0.5.0-rc.1'\nfiles: []\n" }
    }
    const ok = await latestDesktopVersion({ channel: 'develop', env: { DSH_DESKTOP_APP_UPDATE_YML: yml }, fetchFn, currentVersion: '0.3.0-rc.4' })
    assert.deepEqual(ok, { ok: true, version: '0.5.0-rc.1', channel: 'develop' })
    assert.equal(calls[0].url, 'https://feed.example/base/develop.yml')
    assert.equal(calls[0].headers['x-client-update-channel'], 'develop')
    assert.equal(calls[0].headers['x-client-version'], '0.3.0-rc.4')
    assert.equal(calls[0].headers['x-client-arch'], process.arch === 'arm64' ? 'arm64' : 'x64')
    assert.match(calls[0].headers['x-client-platform'], /^desktop-(win|mac|linux)$/)

    const bad = await latestDesktopVersion({ channel: 'stable', env: { DSH_DESKTOP_APP_UPDATE_YML: yml }, fetchFn: async () => ({ ok: false, status: 503 }) })
    assert.equal(bad.ok, false)
    assert.match(bad.error, /HTTP 503/)
    const garbled = await latestDesktopVersion({ channel: 'stable', env: { DSH_DESKTOP_APP_UPDATE_YML: yml }, fetchFn: async () => ({ ok: true, status: 200, text: async () => 'nothing here' }) })
    assert.equal(garbled.ok, false)
    assert.match(garbled.error, /没有可用的版本号/)
    const wrongChannel = await latestDesktopVersion({ channel: 'beta', env: { DSH_DESKTOP_APP_UPDATE_YML: yml }, fetchFn })
    assert.equal(wrongChannel.ok, false)
    const network = await latestDesktopVersion({ channel: 'stable', env: { DSH_DESKTOP_APP_UPDATE_YML: yml }, fetchFn: async () => { throw new Error('ECONNRESET') } })
    assert.equal(network.ok, false)
    assert.match(network.error, /ECONNRESET/)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('panel 服务 preflight：只读、校验入参、返回与 preflightUpdate 同形', async (t) => {
  const { profileDir } = await makeProfile(t, {
    bundles: ['old-x'],
    deps: { 'old-x': { manifest: { name: 'old-x', version: '1.0.0', engines: { dsh: '^0.2.0' } } } },
  })
  const service = createPanelService({ dshHome: path.dirname(profileDir), profileDir })
  const ok = await service.preflight({ targetVersion: '0.4.0' })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(ok.value.targetVersion, '0.4.0')
  assert.equal(ok.value.rows.length, 1)
  assert.equal(ok.value.rows[0].enabled, true)
  const bad = await service.preflight({ targetVersion: 'oops' })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'bad-version')
  const empty = await service.preflight({})
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'bad-request')
  // 预检不改 profile：再读一次 package.json / 没有多出文件
  const { readFile, readdir } = await import('node:fs/promises')
  const pkg = JSON.parse(await readFile(path.join(profileDir, 'package.json'), 'utf8'))
  assert.deepEqual(pkg.dsh.profile.bundles, ['old-x'])
  assert.deepEqual((await readdir(profileDir)).sort(), ['node_modules', 'package.json'])
})
