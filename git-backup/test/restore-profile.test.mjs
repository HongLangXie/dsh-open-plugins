/**
 * restore.js 的 **profile / settings 写回安全**测试（从 restore.test.mjs 拆出来，避免单文件超 600 行）。
 *
 * 覆盖三件审计发现的事：
 *
 * 1. `cordis.patch.yml` 写前必须验内容——写坏 = DSH 启动即报 `must be a top-level YAML array`，
 *    连 crash-guard 都救不了（它自己也在被摘的 profile 里）；
 * 2. 所有 profile 文件与 `settings.yaml` 覆盖前都要留 `.bak-<时间戳>`；
 * 3. `profile/<名>/` 下只允许采集清单里的文件名，`node_modules/...` 之类一律 ignored。
 *
 * 全部跑在 `mkdtemp` 的假 DSH_HOME 上，一个字节都不碰真实 `~/.dsh`。
 *
 * 跑法：node --test plugins/git-backup/test/restore-profile.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { applyRestore, planRestore } from '../src/restore.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-restore-profile-'))

/** 组装一棵只含 profile / settings 的备份树（本文件用不到会话与工作区）。 */
function buildTree({ profiles = {}, settings } = {}) {
  const files = new Map()
  for (const [profile, entries] of Object.entries(profiles)) {
    for (const [name, content] of Object.entries(entries)) {
      const text = typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`
      files.set(`profile/${profile}/${name}`, Buffer.from(text, 'utf8'))
    }
  }
  if (settings !== undefined) files.set('settings.yaml', Buffer.from(settings, 'utf8'))
  files.set('manifest.json', Buffer.from('{}', 'utf8'))
  files.set('README.md', Buffer.from('# 这份备份是什么\n', 'utf8'))
  return { files, manifest: { formatVersion: 1 } }
}

test('cordis.patch.yml 是 JSON（不是 YAML 列表）→ 拒绝写入，原文件一个字节不动', async () => {
  const home = await makeTmp()
  try {
    const profileDir = path.join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    const original = '- insert:\n    - dsh-todo\n'
    await writeFile(path.join(profileDir, 'cordis.patch.yml'), original, 'utf8')

    const tree = buildTree({ profiles: { desktop: { 'cordis.patch.yml': '{"bad": true}' } } })
    const plan = await planRestore(tree, { dshHome: home, mode: 'merge', profileOnly: true })
    assert.equal(plan.profileFiles.length, 0, '不合法的 patch 不许进计划')
    const rejected = plan.ignored.find((item) => item.from === 'profile/desktop/cordis.patch.yml')
    assert.ok(rejected, '要记进 ignored 并说明原因')
    assert.match(rejected.reason, /内容不合法/)
    assert.match(rejected.reason, /拒绝写入/)

    const applied = await applyRestore(plan, { dshHome: home })
    assert.equal(await readFile(path.join(profileDir, 'cordis.patch.yml'), 'utf8'), original, '原文件必须原样')
    assert.deepEqual(applied.writtenPaths, [])
    assert.deepEqual((await readdir(profileDir)).filter((name) => name.includes('.bak-')), [], '拒绝写就不该留备份')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('cordis.patch.yml 是合法 YAML 数组 → 正常写，并留 .bak-<时间戳>', async () => {
  const home = await makeTmp()
  try {
    const profileDir = path.join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    const original = '- insert:\n    - dsh-old\n'
    const next = '- insert:\n    - dsh-todo\n'
    await writeFile(path.join(profileDir, 'cordis.patch.yml'), original, 'utf8')

    const tree = buildTree({ profiles: { desktop: { 'cordis.patch.yml': next } } })
    const plan = await planRestore(tree, { dshHome: home, mode: 'merge', profileOnly: true })
    assert.equal(plan.profileFiles.length, 1)
    assert.ok(plan.profileFiles[0].backupTo?.includes('cordis.patch.yml.bak-'), '写前必须留 .bak-<时间戳>')

    const applied = await applyRestore(plan, { dshHome: home })
    assert.equal(await readFile(path.join(profileDir, 'cordis.patch.yml'), 'utf8'), next)
    const backups = (await readdir(profileDir)).filter((name) => name.startsWith('cordis.patch.yml.bak-'))
    assert.equal(backups.length, 1)
    assert.equal(await readFile(path.join(profileDir, backups[0]), 'utf8'), original, '备份必须是原文件原样')
    assert.equal(applied.backupPaths.length, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('profile/<名>/ 下清单外的路径（node_modules/...）→ ignored，不写盘', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({ profiles: { desktop: { 'package.json': { name: 'p' } } } })
    tree.files.set('profile/desktop/node_modules/x/index.js', Buffer.from('module.exports = 1\n', 'utf8'))
    const plan = await planRestore(tree, { dshHome: home, mode: 'merge', profileOnly: true })
    assert.equal(plan.profileFiles.length, 1, '只有 package.json 进计划')
    const ignored = plan.ignored.find((item) => item.from === 'profile/desktop/node_modules/x/index.js')
    assert.ok(ignored, '清单外的路径要记进 ignored')
    assert.match(ignored.reason, /不在采集清单里/)

    await applyRestore(plan, { dshHome: home })
    assert.equal(await stat(path.join(home, 'profiles', 'desktop', 'node_modules')).catch(() => 'absent'), 'absent')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('settings.yaml 恢复前也留 .bak-<时间戳>', async () => {
  const home = await makeTmp()
  try {
    await writeFile(path.join(home, 'settings.yaml'), 'theme: light\n', 'utf8')
    const tree = buildTree({ settings: 'theme: dark\n' })
    const plan = await planRestore(tree, { dshHome: home, mode: 'merge', profileOnly: true })
    assert.equal(plan.settingsFiles.length, 1)
    assert.ok(plan.settingsFiles[0].backupTo?.includes('settings.yaml.bak-'))

    await applyRestore(plan, { dshHome: home })
    assert.equal(await readFile(path.join(home, 'settings.yaml'), 'utf8'), 'theme: dark\n')
    const backups = (await readdir(home)).filter((name) => name.startsWith('settings.yaml.bak-'))
    assert.equal(backups.length, 1)
    assert.equal(await readFile(path.join(home, backups[0]), 'utf8'), 'theme: light\n')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('pnpm-lock.yaml / pnpm-workspace.yaml 写前同样留 .bak-<时间戳>', async () => {
  const home = await makeTmp()
  try {
    const profileDir = path.join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    await writeFile(path.join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8')
    await writeFile(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages: []\n', 'utf8')

    const tree = buildTree({
      profiles: {
        desktop: {
          'pnpm-lock.yaml': 'lockfileVersion: 9\n# 新\n',
          'pnpm-workspace.yaml': 'packages:\n  - plugins/*\n',
        },
      },
    })
    const plan = await planRestore(tree, { dshHome: home, mode: 'merge', profileOnly: true })
    assert.equal(plan.profileFiles.length, 2)
    assert.equal(plan.profileFiles.every((item) => item.backupTo?.includes('.bak-')), true)

    await applyRestore(plan, { dshHome: home })
    const names = await readdir(profileDir)
    assert.equal(names.filter((name) => name.startsWith('pnpm-lock.yaml.bak-')).length, 1)
    assert.equal(names.filter((name) => name.startsWith('pnpm-workspace.yaml.bak-')).length, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('手工拼出来的计划带坏 patch：apply 落盘前再验一次，跳过并记进 rejected', async () => {
  const home = await makeTmp()
  try {
    const profileDir = path.join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    const original = '- insert:\n    - dsh-todo\n'
    await writeFile(path.join(profileDir, 'cordis.patch.yml'), original, 'utf8')

    const plan = await planRestore(buildTree({}), { dshHome: home, mode: 'merge', profileOnly: true })
    plan.profileFiles = [
      { from: 'profile/desktop/cordis.patch.yml', to: path.join(profileDir, 'cordis.patch.yml'), backupTo: null, content: Buffer.from('{"bad": true}') },
    ]
    const applied = await applyRestore(plan, { dshHome: home })
    assert.equal(applied.rejected.length, 1)
    assert.match(applied.rejected[0].reason, /内容不合法/)
    assert.equal(await readFile(path.join(profileDir, 'cordis.patch.yml'), 'utf8'), original, '坏 patch 绝不许落盘')
    assert.deepEqual(applied.writtenPaths, [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
