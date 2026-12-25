import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'

import { effectiveBranch, mergeSceneRestore, readSceneScope, sceneHasPlugin } from '../src/scene-scope.js'
import { collectBackup } from '../src/collect.js'

async function makeHome() {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-scene-scope-'))
  const profile = path.join(home, 'profiles', 'desktop')
  await mkdir(path.join(home, 'scenes'), { recursive: true })
  await mkdir(profile, { recursive: true })
  await mkdir(path.join(home, 'engram'), { recursive: true })
  await mkdir(path.join(home, 'webview'), { recursive: true })
  await writeFile(path.join(home, 'engram', 'memory.md'), '# memory\n')
  await writeFile(path.join(home, 'webview', 'sessions.json'), '{"x":1}\n')
  await writeFile(path.join(home, 'scenes', 'config.json'), JSON.stringify({
    version: 1,
    active: 'work',
    scenes: [
      { id: 'work', name: '工作', description: '', plugins: ['work-only'] },
      { id: 'daily', name: '日常', description: '', plugins: ['daily-only'] },
    ],
    common: ['both'],
  }))
  await writeFile(path.join(profile, 'package.json'), JSON.stringify({
    name: 'p',
    dependencies: { 'dsh-plugin-x': '1.0.0', 'work-only': 'link:w', 'daily-only': 'link:d', both: 'link:b' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'both', 'work-only'] } },
  }, null, 2))
  return home
}

test('场景作用域：活动场景、实际启用的 bundle、别场景专属插件', async () => {
  const home = await makeHome()
  try {
    const scope = await readSceneScope(home, 'desktop')
    assert.equal(scope.id, 'work')
    assert.equal(scope.name, '工作')
    assert.deepEqual(scope.enabled, ['@deepseek-ai/dsh-base', 'both', 'work-only'])
    assert.deepEqual(scope.otherPlugins, ['daily-only'])
    assert.equal(effectiveBranch('master', scope), 'master-work')
    assert.equal(effectiveBranch('master/', scope), 'master-work')
    assert.equal(effectiveBranch('master', null), 'master')
    assert.equal(sceneHasPlugin(scope, 'work-only'), true)
    assert.equal(sceneHasPlugin(scope, 'daily-only'), false)
    assert.equal(sceneHasPlugin(null, 'anything'), true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('没有场景配置：返回 null（保持旧行为）', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dsh-no-scene-'))
  try {
    assert.equal(await readSceneScope(home, 'desktop'), null)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('采集：去掉别场景依赖；未启用 engram/webview 则不带它们的数据', async () => {
  const home = await makeHome()
  try {
    const scope = await readSceneScope(home, 'desktop')
    const { files, manifest } = await collectBackup(home, {
      profile: 'desktop', includeSessions: false, includeSettings: false, includeSkills: false,
      includeCredentials: false, includeWebview: true, scene: scope, branch: 'master-work',
    })
    const pkg = JSON.parse(files.get('profile/desktop/package.json').toString('utf8'))
    assert.equal(pkg.dependencies['daily-only'], undefined)
    assert.equal(pkg.dependencies['work-only'], 'link:w')
    assert.equal(pkg.dependencies['dsh-plugin-x'], '1.0.0')
    assert.deepEqual(pkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'both', 'work-only'])
    assert.equal(files.has('engram/memory.md'), false)
    assert.equal(files.has('webview/sessions.json'), false)
    assert.equal(manifest.scene.id, 'work')
    assert.equal(manifest.scene.branch, 'master-work')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('采集：当前场景启用了 engram/webview 就带上，且 manifest.scene 正确', async () => {
  const home = await makeHome()
  try {
    const scope = await readSceneScope(home, 'desktop')
    scope.enabled.push('dsh-plugin-engram', 'dsh-plugin-webview')
    const { files, manifest } = await collectBackup(home, {
      profile: 'desktop', includeSessions: false, includeSettings: false, includeSkills: false,
      includeCredentials: false, includeWebview: true, scene: scope, branch: 'master-work',
    })
    assert.equal(files.has('engram/memory.md'), true)
    assert.equal(files.has('webview/sessions.json'), true)
    assert.equal(manifest.scene.id, 'work')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('恢复合并：备份只带当前场景插件，本机别场景依赖保留、bundles 用备份的', async () => {
  const home = await makeHome()
  try {
    const scope = await readSceneScope(home, 'desktop')
    const tree = { files: new Map() }
    tree.files.set('profile/desktop/package.json', Buffer.from(JSON.stringify({
      name: 'p',
      dependencies: { 'dsh-plugin-x': '1.0.0', 'work-only': 'link:w', both: 'link:b' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'both', 'work-only'] } },
    })))
    await mergeSceneRestore(tree, { dshHome: home, scene: scope, profile: 'desktop' })
    const merged = JSON.parse(tree.files.get('profile/desktop/package.json').toString('utf8'))
    assert.equal(merged.dependencies['daily-only'], 'link:d')
    assert.equal(merged.dependencies['work-only'], 'link:w')
    assert.deepEqual(merged.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'both', 'work-only'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
