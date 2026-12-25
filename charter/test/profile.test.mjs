/**
 * 「仓库里有插件、profile 没装配/没启用」这条自检的测试。
 *
 * 2026-10-19 真机事故：插件合进仓库、check 全过、测试全过，**却忘了装进 profile** → 一次都没运行。
 * 这里守住三件事：
 *   ① 判定本身（缺依赖 / 不在 bundles / 两边都有）→ **一条事实 `插件装配 N/M`，不再是违规**
 *      （2026-10-31 降噪：装不装是本机 profile 的配置选择，不是工作区违规）；
 *   ② ★ 取不到 profile 名、profile 文件不存在、形状不认识 → **未核，不报违规**（换机器不许误报）；
 *   ③ 这条判定确实接进了 `collectWorkspaceReport`（事实会出现在报告里，违规列表里**没有**它）。
 *
 * 全部用**临时目录**造假仓库 + 假 profile，绝不碰真实 profile；一律只读。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { collectWorkspaceReport } from '../src/checks.js'
import { checkProfileWiring, listRepoPlugins, resolveProfile } from '../src/profile.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'charter-profile-'))

async function writeJson(target, value) {
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** 一个假仓库根：`plugins/<名字>/package.json`（包名 = dsh-plugin-<目录名>）。 */
async function makeRepo(plugins) {
  const root = await makeTmp()
  for (const name of plugins) {
    await writeJson(path.join(root, 'plugins', name, 'package.json'), { name: `dsh-plugin-${name}`, version: '0.2.0' })
  }
  return root
}

/** 一个假 profile：`<home>/profiles/<名字>/package.json`。 */
async function makeProfile(name, manifest) {
  const home = await makeTmp()
  await writeJson(path.join(home, 'profiles', name, 'package.json'), manifest)
  return home
}

const envFor = (name) => ({ DSH_PROFILE: name })

test('仓库里有、profile 没装配 → **一条事实**，不是违规；事实里点名缺谁', async () => {
  const repoDir = await makeRepo(['charter', 'ble'])
  const dshHome = await makeProfile('desktop', {
    dependencies: { 'dsh-plugin-ble': 'link:D:/repo/plugins/ble' },
    dsh: { profile: { bundles: ['dsh-plugin-ble'] } },
  })
  try {
    const verdict = await checkProfileWiring({ repoDir, dshHome, env: envFor('desktop') })
    assert.equal(verdict.status, 'mismatch', '状态如实反映"没全装上"')
    assert.deepEqual(verdict.violations, [], '★ 装不装是配置选择，不许报成违规')
    assert.ok(verdict.facts.some((fact) => /1\/2 在本机 profile desktop/.test(fact)))
    assert.ok(verdict.facts.some((fact) => /dsh-plugin-charter（没装配）/.test(fact)), `缺谁要写在事实里：${JSON.stringify(verdict.facts)}`)
  } finally {
    await rm(repoDir, { recursive: true, force: true })
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('装了但不在 dsh.profile.bundles → 同样是事实，说清"没启用"', async () => {
  const repoDir = await makeRepo(['charter'])
  const dshHome = await makeProfile('desktop', {
    dependencies: { 'dsh-plugin-charter': 'link:D:/repo/plugins/charter' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  })
  try {
    const verdict = await checkProfileWiring({ repoDir, dshHome, env: envFor('desktop') })
    assert.equal(verdict.status, 'mismatch')
    assert.deepEqual(verdict.violations, [])
    assert.ok(verdict.facts.some((fact) => /0\/1 在本机 profile desktop/.test(fact)))
    assert.ok(verdict.facts.some((fact) => /dsh-plugin-charter（没启用）/.test(fact)))
  } finally {
    await rm(repoDir, { recursive: true, force: true })
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('两边都有 → 通过（0 违规）', async () => {
  const repoDir = await makeRepo(['charter', 'ble'])
  const dshHome = await makeProfile('desktop', {
    dependencies: {
      'dsh-plugin-charter': 'link:D:/repo/plugins/charter',
      'dsh-plugin-ble': 'link:D:/repo/plugins/ble',
    },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-plugin-charter', 'dsh-plugin-ble'] } },
  })
  try {
    const verdict = await checkProfileWiring({ repoDir, dshHome, env: envFor('desktop') })
    assert.equal(verdict.status, 'pass')
    assert.deepEqual(verdict.violations, [])
    assert.ok(verdict.facts.some((fact) => /2\/2 在本机 profile desktop/.test(fact)))
  } finally {
    await rm(repoDir, { recursive: true, force: true })
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('★ 取不到 profile 名 → 记"未核"，一条违规都不许有（换机器/别的 profile 要能优雅跳过）', async () => {
  const repoDir = await makeRepo(['charter'])
  const dshHome = await makeProfile('desktop', { dependencies: {}, dsh: { profile: { bundles: [] } } })
  try {
    const verdict = await checkProfileWiring({ repoDir, dshHome, env: {} })
    assert.equal(verdict.status, 'unchecked')
    assert.deepEqual(verdict.violations, [], '不许凭猜报违规')
    assert.match(verdict.detail, /取不到当前 profile 名/)
  } finally {
    await rm(repoDir, { recursive: true, force: true })
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('★ profile 清单不存在 → 记"未核"，不报违规', async () => {
  const repoDir = await makeRepo(['charter'])
  const dshHome = await makeTmp() // profiles/desktop 根本不存在
  try {
    const verdict = await checkProfileWiring({ repoDir, dshHome, env: envFor('desktop') })
    assert.equal(verdict.status, 'unchecked')
    assert.deepEqual(verdict.violations, [])
    assert.match(verdict.detail, /profile 清单不存在/)
  } finally {
    await rm(repoDir, { recursive: true, force: true })
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('★ profile 清单没有 dsh.profile.bundles → 记"未核"，不按"全都没启用"报', async () => {
  const repoDir = await makeRepo(['charter'])
  const dshHome = await makeProfile('desktop', { dependencies: { 'dsh-plugin-charter': 'link:x' } })
  try {
    const verdict = await checkProfileWiring({ repoDir, dshHome, env: envFor('desktop') })
    assert.equal(verdict.status, 'unchecked')
    assert.deepEqual(verdict.violations, [])
    assert.match(verdict.detail, /dsh\.profile\.bundles/)
  } finally {
    await rm(repoDir, { recursive: true, force: true })
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('★ profile 清单不是合法 JSON、plugins/ 读不到 → 都是"未核"，不报违规', async () => {
  const repoDir = await makeRepo(['charter'])
  const dshHome = await makeTmp()
  try {
    const manifest = path.join(dshHome, 'profiles', 'desktop', 'package.json')
    await mkdir(path.dirname(manifest), { recursive: true })
    await writeFile(manifest, '{ "dependencies": , }\n', 'utf8')
    const brokenJson = await checkProfileWiring({ repoDir, dshHome, env: envFor('desktop') })
    assert.equal(brokenJson.status, 'unchecked')
    assert.deepEqual(brokenJson.violations, [])

    const noPluginsDir = await checkProfileWiring({ repoDir, dshHome, env: envFor('desktop'), deps: { listPlugins: async () => { throw new Error('ENOENT') } } })
    assert.equal(noPluginsDir.status, 'unchecked')
    assert.match(noPluginsDir.detail, /读不到仓库的 plugins\//)
    assert.deepEqual(noPluginsDir.violations, [])
  } finally {
    await rm(repoDir, { recursive: true, force: true })
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('只认 dsh-plugin-* 的目录：散目录 / 没有 package.json / 坏 JSON 都不参与', async () => {
  const root = await makeTmp()
  try {
    await writeJson(path.join(root, 'plugins', 'charter', 'package.json'), { name: 'dsh-plugin-charter' })
    await writeJson(path.join(root, 'plugins', 'template', 'package.json'), { name: 'my-helper' })
    await mkdir(path.join(root, 'plugins', 'scratch'), { recursive: true })
    await writeJson(path.join(root, 'plugins', 'broken', 'package.json'), { name: 'dsh-plugin-broken' })
    await writeFile(path.join(root, 'plugins', 'broken', 'package.json'), '{ oops\n', 'utf8')

    const plugins = await listRepoPlugins(path.join(root, 'plugins'))
    assert.deepEqual(plugins.map((plugin) => plugin.name), ['dsh-plugin-charter'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('resolveProfile：配置优先，其次 DSH_PROFILE，再次 DSH_PROFILE_DIR 的目录名', () => {
  // 配置钉死时，环境里有什么都不管
  const pinned = resolveProfile({ env: envFor('desktop'), dshHome: 'C:/home', profileName: 'other' })
  assert.equal(pinned.name, 'other')
  assert.equal(pinned.dir, path.join('C:/home', 'profiles', 'other'))

  // DSH_PROFILE_DIR 与名字一致时直接用它（不靠 DSH_HOME 拼）
  const profileDir = path.resolve('C:/h/profiles/desktop')
  const fromDir = resolveProfile({ env: { DSH_PROFILE_DIR: profileDir }, dshHome: 'C:/other-home' })
  assert.equal(fromDir.name, 'desktop')
  assert.equal(fromDir.manifest, path.join(profileDir, 'package.json'))

  // 名字与目录不一致（环境变量陈旧）→ 按 DSH_HOME 重建，不去指别人的 profile
  const mismatched = resolveProfile({ env: { DSH_PROFILE: 'desktop', DSH_PROFILE_DIR: path.resolve('C:/h/profiles/web') }, dshHome: 'C:/h' })
  assert.equal(mismatched.dir, path.join('C:/h', 'profiles', 'desktop'))

  assert.equal(resolveProfile({ env: {} }), undefined)
  assert.equal(resolveProfile({ env: { DSH_PROFILE: '   ' } }), undefined)
})

test('接进了报告：真判定跑在 collectWorkspaceReport 里，装配结果出现在**事实**里（不在违规里）', async () => {
  const root = await makeTmp()
  const dshHome = await makeProfile('desktop', { dependencies: {}, dsh: { profile: { bundles: [] } } })
  try {
    // root/repo 是"仓库目录"：真目录 + 真 plugins/<插件>/package.json
    await mkdir(path.join(root, 'repo', '.git'), { recursive: true })
    await writeJson(path.join(root, 'repo', 'plugins', 'charter', 'package.json'), { name: 'dsh-plugin-charter' })

    const report = await collectWorkspaceReport({
      root,
      settings: { runCheck: false },
      deps: {
        listEntries: async () => [{ name: 'repo', isDirectory: true, isRepo: true }],
        gitBranches: async () => ['work'],
        gitStatusPorcelain: async () => '',
        env: { DSH_PROFILE: 'desktop', DSH_HOME: dshHome },
      },
    })
    assert.deepEqual(report.violations, [], `★ 装配不匹配不许出现在违规里：${JSON.stringify(report.violations)}`)
    assert.ok(report.facts.some((fact) => /插件装配 0\/1 在本机 profile desktop/.test(fact)), `事实里要有它：${JSON.stringify(report.facts)}`)
    assert.ok(report.facts.some((fact) => /dsh-plugin-charter（没装配）/.test(fact)))
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('checkWiring:false → 明确记"未核（本次没查）"，不是悄悄算通过', async () => {
  const root = await makeTmp()
  try {
    const report = await collectWorkspaceReport({
      root,
      settings: { checkWiring: false, runCheck: false },
      deps: { listEntries: async () => [] },
    })
    const item = report.unchecked.find((entry) => entry.check === '插件装配')
    assert.ok(item, '要出现在未核里')
    assert.match(item.detail, /没查/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('没有仓库目录 / 仓库里没有 plugins/ → 这条不适用，静默跳过（既不算违规也不算未核）', async () => {
  const root = await makeTmp()
  try {
    const noRepo = await collectWorkspaceReport({ root, settings: {}, deps: { listEntries: async () => [] } })
    assert.ok(!noRepo.unchecked.some((item) => item.check === '插件装配'), '没有 plugins/ 可对时不加"未核"噪音')
    assert.ok(!noRepo.violations.some((item) => item.check === '插件装配'))

    await mkdir(path.join(root, 'repo', '.git'), { recursive: true })
    await writeFile(path.join(root, 'repo', 'package.json'), '{}\n', 'utf8')
    const noPlugins = await collectWorkspaceReport({ root, settings: {}, deps: { gitBranches: async () => ['work'], gitStatusPorcelain: async () => '', runCheckCommand: async () => ({ status: 'pass', detail: '0 错' }) } })
    assert.deepEqual(noPlugins.unchecked, [], '别的项都合格时，整份报告要干净')
    assert.deepEqual(noPlugins.violations, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
