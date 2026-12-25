// 版本适配的纯函数 + 端到端（临时目录造假 profile）测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  parseVersion, compareVersions, satisfies, adaptRange, unmetRequirements,
  localLinkDir, planCompat, runCompatPhase, readRuntimeVersion, ACTIONS,
} from '../src/compat.js'

test('parseVersion / compareVersions 按 semver 语义', () => {
  assert.deepEqual(parseVersion('0.3.0-rc.4'), { major: 0, minor: 3, patch: 0, pre: ['rc', '4'] })
  assert.equal(parseVersion('不是版本'), null)
  assert.equal(compareVersions('0.3.0-rc.4', '0.3.0'), -1)
  assert.equal(compareVersions('0.3.0', '0.2.9'), 1)
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1)
  assert.equal(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
})

test('satisfies 覆盖 ^ / ~ / 比较符 / || / 通配 / prerelease', () => {
  assert.equal(satisfies('0.3.0-rc.4', '^0.3.0-rc.4'), true)
  // ^0.2.0 的上界是 0.3.0-0，0.3.0-rc.4 已经越过它 —— 这正是 remote-ssh 被 0.3 运行时拒掉的原因。
  assert.equal(satisfies('0.3.0-rc.4', '^0.2.0'), false)
  assert.equal(satisfies('0.2.9', '^0.2.0'), true)
  assert.equal(satisfies('0.3.0', '^0.2.1'), false)
  assert.equal(satisfies('0.2.1-rc.1', '^0.1.0-rc.6 || ^0.1.5-rc.1 || ^0.2.1-rc.1'), true)
  assert.equal(satisfies('0.3.0-rc.4', '^0.1.0-rc.6 || ^0.1.5-rc.1 || ^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.1'), false)
  assert.equal(satisfies('0.4.0-rc.1', '^0.3.0-rc.4'), false)
  assert.equal(satisfies('1.2.3', '>=1.2.0 <2.0.0'), true)
  assert.equal(satisfies('1.2.3', '~1.2.0'), true)
  assert.equal(satisfies('1.3.0', '~1.2.0'), false)
  assert.equal(satisfies('0.2.5', '0.2.x'), true)
  assert.equal(satisfies('1.0.0', '*'), true)
  assert.equal(satisfies('1.0.0', ''), false)
  assert.equal(satisfies('1.0.0', '不是范围'), false)
})

test('unmetRequirements：engines.dsh 优先，peer 只认 @deepseek-ai/dsh*', () => {
  const runtime = '0.3.0-rc.4'
  assert.deepEqual(unmetRequirements({ peerDependencies: { '@deepseek-ai/dsh-tools': '^0.3.0-rc.4' } }, runtime), {})
  assert.deepEqual(
    unmetRequirements({ peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0-rc.1' } }, runtime),
    { '@deepseek-ai/dsh-tools': '^0.2.0-rc.1' },
  )
  // 非 dsh 系 peer 不管
  assert.deepEqual(unmetRequirements({ peerDependencies: { react: '^19.0.0' } }, runtime), {})
  // engines.dsh 一旦存在就单独决定，peer 全部忽略
  assert.deepEqual(
    unmetRequirements({ engines: { dsh: '>=0.3.0-rc.4' }, peerDependencies: { '@deepseek-ai/dsh-tools': '^0.1.0' } }, runtime),
    {},
  )
  assert.deepEqual(
    unmetRequirements({ engines: { dsh: '^0.2.0' }, peerDependencies: { '@deepseek-ai/dsh-tools': '^0.3.0-rc.4' } }, runtime),
    { 'engines.dsh': '^0.2.0' },
  )
  // workspace:^ 按运行时版本算
  assert.deepEqual(unmetRequirements({ peerDependencies: { '@deepseek-ai/dsh-tools': 'workspace:^' } }, runtime), {})
})

test('adaptRange：已覆盖不动，未覆盖追加，幂等', () => {
  assert.equal(adaptRange('^0.3.0-rc.4', '0.3.0-rc.4'), '^0.3.0-rc.4')
  assert.equal(adaptRange('^0.2.0-rc.1', '0.3.0-rc.4'), '^0.2.0-rc.1 || ^0.3.0-rc.4')
  const once = adaptRange('^0.2.0-rc.1', '0.3.0-rc.4')
  assert.equal(adaptRange(once, '0.3.0-rc.4'), once)
  assert.equal(adaptRange('workspace:^', '0.3.0-rc.4'), 'workspace:^')
  assert.equal(adaptRange('', '0.3.0-rc.4'), '^0.3.0-rc.4')
})

test('localLinkDir：只认 link: 指向的绝对目录', () => {
  assert.equal(localLinkDir('link:D:/repo/plugins/x'), path.resolve('D:/repo/plugins/x'))
  assert.equal(localLinkDir('link:../rel'), path.resolve('../rel'))
  assert.equal(localLinkDir('^1.2.3'), null)
  assert.equal(localLinkDir('file:./x.tgz'), null)
  assert.equal(localLinkDir(null), null)
})

test('planCompat：link 可适配、registry 只报告、engines.dsh 不碰、兼容的不占行', () => {
  const runtimeVersion = '0.3.0-rc.4'
  const manifests = {
    'dsh-plugin-mine': { peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0-rc.1' } },
    'third-party': { peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0-rc.1' } },
    'engines-only': { engines: { dsh: '^0.2.0' }, peerDependencies: {} },
    'dsh-plugin-fine': { peerDependencies: { '@deepseek-ai/dsh-tools': '^0.3.0-rc.4' } },
  }
  const dependencies = {
    'dsh-plugin-mine': 'link:D:/repo/plugins/mine',
    'third-party': '^1.0.0',
    'engines-only': 'link:D:/repo/plugins/engines-only',
    'dsh-plugin-fine': 'link:D:/repo/plugins/fine',
  }
  const rows = planCompat({ dependencies, runtimeVersion, manifests })
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]))
  assert.equal(byName['dsh-plugin-mine'].action, ACTIONS.ADAPTED)
  assert.equal(byName['third-party'].action, ACTIONS.REPORT)
  assert.equal(byName['third-party'].kind, 'registry')
  assert.equal(byName['engines-only'].action, ACTIONS.REPORT)
  assert.match(byName['engines-only'].reason, /engines\.dsh/)
  assert.equal(byName['dsh-plugin-fine'].action, ACTIONS.ENTRY)
})

test('runCompatPhase：只改 link 包的 peer，写备份，第三方原样，二次运行幂等', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'guard-compat-'))
  try {
    const dshHome = path.join(root, 'home')
    const profileDir = path.join(root, 'profile')
    const mineDir = path.join(root, 'repo', 'plugins', 'mine')
    await mkdir(path.join(profileDir, 'node_modules'), { recursive: true })
    await mkdir(mineDir, { recursive: true })
    await mkdir(dshHome, { recursive: true })

    const mineManifest = {
      name: 'dsh-plugin-mine',
      version: '1.2.3',
      peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0-rc.1', '@deepseek-ai/cordis': '^4.0.1' },
    }
    await writeFile(path.join(mineDir, 'package.json'), `${JSON.stringify(mineManifest, null, 2)}\n`)
    await writeFile(path.join(profileDir, 'package.json'), `${JSON.stringify({
      name: 'p',
      dependencies: {
        'dsh-plugin-mine': `link:${mineDir.replace(/\\/g, '/')}`,
        'third-party': '^1.0.0',
      },
    }, null, 2)}\n`)

    // node_modules/<name> 指向真实目录：这里直接用软链的替代品 —— 写一份 manifest 就够（plan 只读 manifest）
    await mkdir(path.join(profileDir, 'node_modules', 'dsh-plugin-mine'), { recursive: true })
    await writeFile(path.join(profileDir, 'node_modules', 'dsh-plugin-mine', 'package.json'), `${JSON.stringify(mineManifest, null, 2)}\n`)
    await mkdir(path.join(profileDir, 'node_modules', 'third-party'), { recursive: true })
    await writeFile(path.join(profileDir, 'node_modules', 'third-party', 'package.json'), `${JSON.stringify({
      name: 'third-party',
      version: '1.0.0',
      peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0-rc.1' },
    }, null, 2)}\n`)

    const first = await runCompatPhase({ dshHome, profileDir, settings: { autoAdaptCompat: true, maxAdapts: 5 }, runtimeVersion: '0.3.0-rc.4' })
    assert.equal(first.ok, true)
    assert.deepEqual(first.needRestart, ['dsh-plugin-mine'])
    const adapted = JSON.parse(await readFile(path.join(mineDir, 'package.json'), 'utf8'))
    assert.equal(adapted.peerDependencies['@deepseek-ai/dsh-tools'], '^0.2.0-rc.1 || ^0.3.0-rc.4')
    assert.equal(adapted.peerDependencies['@deepseek-ai/cordis'], '^4.0.1')
    const backups = await readdir(path.join(dshHome, 'guard-check', 'compat-backup'))
    assert.equal(backups.length, 1)
    // 第三方没被动过
    const third = JSON.parse(await readFile(path.join(profileDir, 'node_modules', 'third-party', 'package.json'), 'utf8'))
    assert.equal(third.peerDependencies['@deepseek-ai/dsh-tools'], '^0.2.0-rc.1')
    assert.equal(first.reports.length, 1)

    // 第二轮：manifest 已经满足 → 不再适配、不再产生备份
    const second = await runCompatPhase({ dshHome, profileDir, settings: { autoAdaptCompat: true }, runtimeVersion: '0.3.0-rc.4' })
    assert.deepEqual(second.needRestart, [])
    assert.equal((await readdir(path.join(dshHome, 'guard-check', 'compat-backup'))).length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runCompatPhase：关掉开关、读不到版本、坏 profile 都只出报告不抛', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'guard-compat-off-'))
  try {
    const dshHome = path.join(root, 'home')
    const profileDir = path.join(root, 'profile')
    await mkdir(profileDir, { recursive: true })
    // 2026-12-22 起两个开关分开：autoAdaptCompat 只管 link 插件那一半，第三方临时放行由 autoExemptCompat 单独控制。
    const off = await runCompatPhase({ dshHome, profileDir, settings: { autoAdaptCompat: false, autoExemptCompat: false }, runtimeVersion: '0.3.0-rc.4' })
    assert.match(off.text, /已按设置关闭/)
    // 只关 link 适配、第三方临时放行仍开：不会整段直接关掉（仍去读 profile 做判定）
    const onlyAdaptOff = await runCompatPhase({ dshHome, profileDir, settings: { autoAdaptCompat: false, autoExemptCompat: true }, runtimeVersion: '0.3.0-rc.4' })
    assert.equal(onlyAdaptOff.ok, false, '空 profile 目录读不到 package.json 应报 ok:false，而不是「已按设置关闭」')
    assert.doesNotMatch(onlyAdaptOff.text, /已按设置关闭/)
    const noVersion = await runCompatPhase({ dshHome, profileDir, settings: {}, runtimeVersion: null })
    assert.equal(noVersion.ok, false)
    const badProfile = await runCompatPhase({ dshHome, profileDir, settings: {}, runtimeVersion: '0.3.0-rc.4' })
    assert.equal(badProfile.ok, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readRuntimeVersion：拿不到就不猜', () => {
  const previous = process.env.DSH_INSTALL_DIR
  delete process.env.DSH_INSTALL_DIR
  try {
    assert.equal(readRuntimeVersion({ installDir: undefined }), null)
  } finally {
    if (previous !== undefined) process.env.DSH_INSTALL_DIR = previous
  }
})

test('readRuntimeVersion：本机装了 DSH 时能读出真实版本（含 asar 兜底）', { skip: !process.env.DSH_INSTALL_DIR }, () => {
  const version = readRuntimeVersion()
  assert.equal(typeof version, 'string')
  assert.ok(parseVersion(version), `拿到的版本应是语义化版本，实际 ${version}`)
})
