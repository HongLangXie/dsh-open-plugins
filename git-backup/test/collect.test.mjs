/**
 * inventory.js / collect.js 的测试。
 *
 * 两个模块都跑在临时沙箱的假 DSH_HOME 上，**不读写用户真实的 .dsh**。
 * 重点：来源推导的每种 kind、lockfile 解析失败时的降级、备份树的确定性（键序 + 哈希）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { buildInventory, commitOf, describePluginSource, listProfiles, parseLockfileImporters } from '../src/inventory.js'
import { collectBackup, contentSignature, manualFollowUps, sameContent } from '../src/collect.js'
import { compress, encodeSegment, projectKey } from '../src/paths.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-collect-'))

const LOCKFIXTURE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: false

importers:

  .:
    dependencies:
      '@scope/from-registry':
        specifier: ^1.2.3
        version: 1.2.3
      from-github:
        specifier: github:owner/repo
        version: https://codeload.github.com/owner/repo/tar.gz/159126c47781b1ef7ed8f0a5e8154b043d5497be
      from-file:
        specifier: file:../local-plugin
        version: file:../local-plugin
      from-link:
        specifier: link:D:/somewhere/plugin
        version: link:D:/somewhere/plugin

packages:

  '@scope/from-registry@1.2.3':
    resolution: {integrity: sha512-xxx}
`

test('sameContent：只比内容文件的 sha256（manifest 自己的时间戳不算变化）', () => {
  const files = { 'manifest.json': { sha256: 'ignored' }, 'sessions/a': { sha256: 'aaa' }, 'workspaces.json': { sha256: 'bbb' } }
  const remote = { createdAt: '2026-01-01T00:00:00.000Z', machine: 'PC-A', files }
  // 本机这次只有 manifest 的 createdAt 变了（那正是**每次都会变**的东西）→ 内容一致
  const local = { createdAt: '2026-01-02T09:00:00.000Z', machine: 'PC-A', files: { ...files } }
  assert.equal(sameContent(remote, local), true)
  assert.equal(contentSignature(remote), contentSignature(local), '键序不同也要算同一个指纹')

  // 任何一个内容文件变了 → 不一致
  assert.equal(sameContent(remote, { ...local, files: { ...files, 'sessions/a': { sha256: 'ccc' } } }), false)
  // 多一个 / 少一个文件 → 不一致
  assert.equal(sameContent(remote, { ...local, files: { ...files, 'sessions/b': { sha256: 'ddd' } } }), false)
  assert.equal(sameContent(remote, { ...local, files: { 'sessions/a': { sha256: 'aaa' } } }), false)

  // 认不出形状时**必须**判"不一致"（判重只是省事，不能变成漏备的理由）
  assert.equal(sameContent(undefined, local), false)
  assert.equal(sameContent(remote, undefined), false)
  assert.equal(sameContent({ files: {} }, { files: {} }), false)
  assert.equal(sameContent({ files: '不是对象' }, local), false)
  assert.equal(contentSignature(undefined), null)
})

test('parseLockfileImporters：只认根 importer 的依赖表', () => {
  const map = parseLockfileImporters(LOCKFIXTURE)
  assert.equal(map.size, 4)
  assert.equal(map.get('@scope/from-registry').version, '1.2.3')
  assert.equal(map.get('from-github').specifier, 'github:owner/repo')
  assert.ok(map.get('from-github').version.includes('codeload.github.com'))
  // packages 段落里的条目不能被误当成依赖
  assert.equal(map.has('@scope/from-registry@1.2.3'), false)
})

test('parseLockfileImporters：结构不认识时返回空表（优雅降级，不猜）', () => {
  assert.equal(parseLockfileImporters('').size, 0)
  assert.equal(parseLockfileImporters('lockfileVersion: 5.4\nsomeOther:\n  a: 1\n').size, 0)
  assert.equal(parseLockfileImporters(undefined).size, 0)
})

test('commitOf：从 codeload 直链里挖出 commit', () => {
  assert.equal(
    commitOf('https://codeload.github.com/owner/repo/tar.gz/159126c47781b1ef7ed8f0a5e8154b043d5497be'),
    '159126c47781b1ef7ed8f0a5e8154b043d5497be',
  )
  assert.equal(commitOf(undefined), undefined)
})

test('describePluginSource：五种来源都认得出来', () => {
  const registry = describePluginSource('^1.2.3', { version: '1.2.3' }, 'some-pkg')
  assert.equal(registry.kind, 'registry')
  assert.equal(registry.version, '1.2.3')
  assert.match(registry.url, /npmjs\.com\/package\/some-pkg/)

  const github = describePluginSource('github:plocr/dsh-commandcode-goat', {
    version: 'https://codeload.github.com/plocr/dsh-commandcode-goat/tar.gz/159126c47781b1ef7ed8f0a5e8154b043d5497be',
  })
  assert.equal(github.kind, 'git')
  assert.equal(github.url, 'https://github.com/plocr/dsh-commandcode-goat.git')
  assert.equal(github.commit, '159126c47781b1ef7ed8f0a5e8154b043d5497be')

  const gitee = describePluginSource('git+https://gitee.com/u/r.git#v1.0.0')
  assert.equal(gitee.kind, 'git')
  assert.equal(gitee.url, 'https://gitee.com/u/r.git')

  const file = describePluginSource('file:../local-plugin')
  assert.equal(file.kind, 'file')
  assert.match(file.note, /换到别的电脑必然失效/, '本机路径必须被标成换机失效')

  const link = describePluginSource('link:D:/somewhere/plugin')
  assert.equal(link.kind, 'link')
  assert.match(link.note, /换到别的电脑必然失效/)

  const absolute = describePluginSource('D:\\abs\\plugin')
  assert.equal(absolute.kind, 'file')

  const tarball = describePluginSource('https://example.com/x.tgz')
  assert.equal(tarball.kind, 'url')

  // 锁文件里没有 → 必须说出来，不能假装有版本
  const unresolved = describePluginSource('^2.0.0', undefined, 'new-pkg')
  assert.equal(unresolved.version, undefined)
  assert.match(unresolved.note, /版本未解析/)
})

test('buildInventory：enabled 跟随 bundles，builtin 也要记一笔', async () => {
  const home = await makeTmp()
  try {
    const dir = path.join(home, 'profiles', 'desktop')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'from-registry': '^1.2.3', 'from-github': 'github:owner/repo' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'from-registry'] } },
    }))
    await writeFile(path.join(dir, 'pnpm-lock.yaml'), LOCKFIXTURE)

    const inventory = await buildInventory(home, 'desktop')
    assert.deepEqual(inventory.bundles, ['@deepseek-ai/dsh-base', 'from-registry'])
    const byName = new Map(inventory.plugins.map((p) => [p.name, p]))
    assert.equal(byName.get('from-registry').enabled, true, '在 bundles 里 = 已启用')
    assert.equal(byName.get('from-github').enabled, false, '装了但没进 bundles = 未启用')
    assert.equal(byName.get('from-github').source.kind, 'git')
    assert.equal(byName.get('@deepseek-ai/dsh-base').enabled, true, 'bundles 里没有依赖声明的也要记')
    assert.equal(byName.get('@deepseek-ai/dsh-base').source.kind, 'builtin')

    // 没有 lockfile 时要给出问题说明，而不是静默
    await rm(path.join(dir, 'pnpm-lock.yaml'))
    const noLock = await buildInventory(home, 'desktop')
    assert.ok(noLock.problems.some((p) => /pnpm-lock\.yaml/.test(p)))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('listProfiles：只认有 package.json 的目录，跳过 node_modules', async () => {
  const home = await makeTmp()
  try {
    await mkdir(path.join(home, 'profiles', 'node_modules'), { recursive: true })
    await mkdir(path.join(home, 'profiles', 'web'), { recursive: true })
    await mkdir(path.join(home, 'profiles', 'desktop'), { recursive: true })
    await writeFile(path.join(home, 'profiles', 'desktop', 'package.json'), '{}')
    assert.deepEqual(await listProfiles(home), ['desktop'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

/** 造一个假 DSH_HOME：1 个 profile、1 个工作区、2 个会话（其中一个有两代格式文件）。 */
async function makeFakeHome({ withSettings = true, withSkills = true, wrongBucket = false } = {}) {
  const home = await makeTmp()
  const profileDir = path.join(home, 'profiles', 'desktop')
  await mkdir(profileDir, { recursive: true })
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dependencies: { 'from-github': 'github:owner/repo' },
    dsh: { profile: { bundles: ['from-github'] } },
  }))
  await writeFile(path.join(profileDir, 'pnpm-lock.yaml'), LOCKFIXTURE)
  await writeFile(path.join(profileDir, 'cordis.patch.yml'), '- id: x\n')

  await mkdir(path.join(home, 'storages'), { recursive: true })
  await writeFile(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['w1'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { w1: { path: 'D:\\proj', title: 'proj', sessionIds: ['session-a', 'session-b'], createdAt: '', updatedAt: '' } } },
  }))

  const cwd = 'D:\\proj'
  const bucketName = wrongBucket ? '--WRONG--' : projectKey(cwd)
  for (const id of ['session-a', 'session-b']) {
    const dir = path.join(home, 'sessions', bucketName, encodeSegment(id))
    await mkdir(dir, { recursive: true })
    const header = { type: 'session', version: 4, id, createdAt: 1, cwd, isSeeded: false, delegationDepth: 0 }
    await writeFile(path.join(dir, 'session.v4.jsonl.zstd'), compress(Buffer.from(`${JSON.stringify(header)}\n{"e":1}\n`, 'utf8'), 'zstd'))
    if (id === 'session-a') {
      // 老世代文件也必须一起带走
      await writeFile(path.join(dir, 'session.jsonl.zstd'), compress(Buffer.from(`${JSON.stringify({ ...header, version: 0 })}\n`, 'utf8'), 'zstd'))
    }
  }

  if (withSettings) await writeFile(path.join(home, 'settings.yaml'), 'ui-theme:\n  preference: dark\n')
  if (withSkills) {
    await mkdir(path.join(home, 'skills', 'my-skill'), { recursive: true })
    await writeFile(path.join(home, 'skills', 'my-skill', 'SKILL.md'), '# my skill\n')
  }
  // 密钥文件：**绝不能**被采集
  await writeFile(path.join(home, '.credentials.yaml'), 'version: 1\nrefs:\n  SECRET: abc\n')
  return home
}

test('collectBackup：布局正确、密钥不入库、会话按 header 的 cwd 重新分桶', async () => {
  const home = await makeFakeHome({ wrongBucket: true })
  try {
    const { files, manifest, stats } = await collectBackup(home, { now: new Date('2026-01-01T00:00:00Z'), machine: 'test-machine' })
    const keys = [...files.keys()]

    // profile 文件
    assert.ok(keys.includes('profile/desktop/package.json'))
    assert.ok(keys.includes('profile/desktop/pnpm-lock.yaml'))
    assert.ok(keys.includes('profile/desktop/cordis.patch.yml'))
    assert.ok(keys.includes('workspaces.json'))
    assert.ok(keys.includes('settings.yaml'))
    assert.ok(keys.includes('skills/my-skill/SKILL.md'))
    assert.ok(keys.includes('manifest.json'))
    assert.ok(keys.includes('README.md'))

    // 会话：桶名必须由 header 的 cwd 重算，不能沿用磁盘上那个错的
    const expectedBucket = projectKey('D:\\proj')
    assert.ok(keys.includes(`sessions/${expectedBucket}/${encodeSegment('session-a')}/session.v4.jsonl.zstd`))
    assert.ok(keys.includes(`sessions/${expectedBucket}/${encodeSegment('session-a')}/session.jsonl.zstd`), '老世代也要带')
    assert.ok(!keys.some((key) => key.includes('--WRONG--')), '不该沿用磁盘上的桶名')

    // 密钥永不入库
    assert.ok(!keys.some((key) => /credential/i.test(key)), '密钥文件绝不能被采集')
    assert.equal(manifest.stats.sessions, 2)
    assert.equal(manifest.stats.sessionFiles, 3)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('collectBackup：确定性——两次采集的键序与逐文件哈希完全一致', async () => {
  const home = await makeFakeHome()
  try {
    const first = await collectBackup(home, { now: new Date('2026-01-01T00:00:00Z'), machine: 'm' })
    const second = await collectBackup(home, { now: new Date('2026-02-02T00:00:00Z'), machine: 'm' })

    const firstKeys = Object.keys(first.manifest.files)
    const secondKeys = Object.keys(second.manifest.files)
    assert.deepEqual(firstKeys, secondKeys, '键序必须一致（否则滚动提交天天产生 diff）')
    // 键序是按字典序排的
    assert.deepEqual(firstKeys, [...firstKeys].sort())
    // 逐文件哈希一致
    for (const [rel, meta] of Object.entries(first.manifest.files)) {
      assert.equal(second.manifest.files[rel].sha256, meta.sha256, `${rel} 的哈希不稳定`)
    }
    // 内容文件的字节也必须一致（manifest 里的 createdAt 会是唯一差异）
    for (const [rel, buffer] of first.files) {
      if (rel === 'manifest.json' || rel === 'README.md') continue
      assert.ok(buffer.equals(second.files.get(rel)), `${rel} 的内容不稳定`)
    }
    assert.notEqual(first.manifest.createdAt, second.manifest.createdAt)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('collectBackup：settings/skills 不存在时给出提示而不是报错', async () => {
  const home = await makeFakeHome({ withSettings: false, withSkills: false })
  try {
    const { files, manifest } = await collectBackup(home)
    assert.ok(!files.has('settings.yaml'))
    assert.ok(!files.has('skills/my-skill/SKILL.md'))
    assert.ok(manifest.notes.some((note) => /settings\.yaml/.test(note)))
    assert.ok(manifest.notes.some((note) => /skills/.test(note)))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('collectBackup：includeSettings/includeSkills 可以关掉', async () => {
  const home = await makeFakeHome()
  try {
    const { files } = await collectBackup(home, { includeSettings: false, includeSkills: false })
    assert.ok(!files.has('settings.yaml'))
    assert.ok(![...files.keys()].some((key) => key.startsWith('skills/')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('collectBackup：includeSessions=false 时不采会话，且统计归零、README 说明原因', async () => {
  const home = await makeFakeHome()
  try {
    const { files, manifest } = await collectBackup(home, { includeSessions: false })
    assert.ok(![...files.keys()].some((key) => key.startsWith('sessions/')), '关掉后不该有任何会话文件')
    assert.equal(manifest.stats.sessions, 0)
    assert.equal(manifest.stats.sessionFiles, 0)
    // 其余配置类内容照常带上
    assert.ok(files.has('profile/desktop/package.json'))
    assert.ok(files.has('workspaces.json'))
    // 恢复方要能看懂"这份备份为什么没有会话"
    assert.ok(manifest.notes.some((note) => /不包含会话正文/.test(note)))
    assert.ok(files.get('README.md').toString('utf8').includes('includeSessions'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('collectBackup：凭据文件默认不进备份，includeCredentials=true 时才带（且带的是原文）', async () => {
  const home = await makeFakeHome()
  try {
    // 默认：`.credentials.yaml` 是明文密钥，绝不进 git 历史（这是默认值，不是"调用方忘了传"）
    const off = await collectBackup(home, { now: new Date('2026-01-01T00:00:00Z'), machine: 'm' })
    assert.ok(
      ![...off.files.keys()].some((key) => /credential/i.test(key)),
      '默认必须不采集凭据文件（明文密钥）',
    )

    // 显式打开：它才进备份，而且只出现在一处（多一份副本 = 多一处泄漏面）
    const on = await collectBackup(home, { now: new Date('2026-01-01T00:00:00Z'), machine: 'm', includeCredentials: true })
    const keys = [...on.files.keys()].filter((key) => /credential/i.test(key))
    assert.equal(keys.length, 1, `打开开关后凭据文件必须恰好出现一处，实际：${keys.join(', ') || '（一个都没有）'}`)
    assert.match(keys[0], /\.credentials\.yaml$/, '备份里要能认出它是哪个文件')
    assert.match(on.files.get(keys[0]).toString('utf8'), /SECRET: abc/, '带出去的必须是文件原文')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('collectBackup：webview 运行数据默认不进备份，includeWebview=true 时进 webview/（原文 + manifest 记账 + README 说明）', async () => {
  const home = await makeTmp()
  try {
    const dir = path.join(home, 'webview')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'sessions.json'), JSON.stringify({ 'example.com': { cookie: 'SECRET=1' } }))
    await writeFile(path.join(dir, 'library.json'), JSON.stringify({ sites: [{ name: 'example.com' }], favorites: [], history: [] }))

    // 默认：站点登录态（明文 cookie）绝不进 git 历史——这是默认值，不是"调用方忘了传"
    const off = await collectBackup(home, { now: new Date('2026-01-01T00:00:00Z'), machine: 'm' })
    assert.ok(![...off.files.keys()].some((key) => key.startsWith('webview/')), '默认必须不采集 webview 数据')
    assert.equal(off.manifest.stats.webviewFiles, 0)

    // 显式打开：两份文件收进 `webview/`，内容是原文
    const on = await collectBackup(home, { now: new Date('2026-01-01T00:00:00Z'), machine: 'm', includeWebview: true })
    assert.ok(on.files.has('webview/sessions.json'), 'includeWebview=true 时备份树里必须有 webview/sessions.json')
    assert.ok(on.files.has('webview/library.json'), 'includeWebview=true 时备份树里必须有 webview/library.json')
    assert.match(on.files.get('webview/sessions.json').toString('utf8'), /SECRET=1/, '带出去的必须是文件原文')
    assert.equal(on.manifest.stats.webviewFiles, 2)
    assert.ok(on.manifest.files['webview/sessions.json'].sha256, 'manifest 要逐文件记账（恢复方以此为准）')
    // README：必须写清它是明文会话 cookie、仓库必须私有；目录说明里也要有一行
    const readme = on.files.get('README.md').toString('utf8')
    assert.match(readme, /includeWebview/)
    assert.match(readme, /明文会话 cookie/)
    assert.match(readme, /私有/)
    assert.match(readme, /\| `webview\/` \|/)
    // 关掉时 README 要说明"为什么没有"（否则换机的人以为站点登录丢了）
    assert.match(off.files.get('README.md').toString('utf8'), /打开 `includeWebview`/)

    // 只有一份存在时：不存在的那份跳过（**不写空文件**），并在提示里说清
    await rm(path.join(dir, 'library.json'))
    const partial = await collectBackup(home, { now: new Date('2026-01-01T00:00:00Z'), machine: 'm', includeWebview: true })
    assert.ok(partial.files.has('webview/sessions.json'))
    assert.ok(!partial.files.has('webview/library.json'), '文件不存在就不要写空文件')
    assert.ok(partial.manifest.notes.some((note) => /webview\/library\.json/.test(note)))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('collectBackup：engram 记忆始终进备份的 engram/（原文 + manifest 记账 + README 说明），缺的文件不写空壳', async () => {
  const home = await makeTmp()
  try {
    // 没有 engram 目录（没装/没用过该插件）时：备份里不出现 engram/，也不报错
    const before = await collectBackup(home, { now: new Date('2026-01-01T00:00:00Z'), machine: 'm' })
    assert.ok(![...before.files.keys()].some((key) => key.startsWith('engram/')), '没有记忆目录就不该有 engram/')
    assert.equal(before.manifest.stats.engramFiles, 0)
    assert.doesNotMatch(before.files.get('README.md').toString('utf8'), /\| `engram\/` \|/)

    const dir = path.join(home, 'engram')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'memory.md'), '# 使用者记忆（方向）\n\n- 一条私有记忆\n')
    await writeFile(path.join(dir, 'archive.md'), '# 已归档的记忆\n\n- 2026-01-01 旧记忆\n')
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ version: 1, entries: {}, pending: {} }))
    // 故意不建 pending.md：不存在的那份跳过，**不写空文件**

    const on = await collectBackup(home, { now: new Date('2026-01-01T00:00:00Z'), machine: 'm' })
    assert.ok(on.files.has('engram/memory.md'), '记忆正文必须在备份树里')
    assert.ok(on.files.has('engram/archive.md'))
    assert.ok(on.files.has('engram/state.json'))
    assert.ok(!on.files.has('engram/pending.md'), '文件不存在就不要写空文件')
    assert.match(on.files.get('engram/memory.md').toString('utf8'), /一条私有记忆/, '带出去的必须是文件原文')
    assert.equal(on.manifest.stats.engramFiles, 3)
    assert.ok(on.manifest.files['engram/memory.md'].sha256, 'manifest 要逐文件记账（恢复方以此为准）')
    assert.ok(on.manifest.notes.some((note) => /engram\/pending\.md/.test(note)), '缺文件要在提示里说清')
    const readme = on.files.get('README.md').toString('utf8')
    assert.match(readme, /\| `engram\/` \|/)
    assert.match(readme, /不在插件仓库/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('manifest 里带着插件清单与来源，且能列出需要人工处理的项', async () => {
  const home = await makeTmp()
  try {
    const dir = path.join(home, 'profiles', 'desktop')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({
      dependencies: { 'from-file': 'file:../local-plugin', ok: '^1.0.0' },
      dsh: { profile: { bundles: ['ok'] } },
    }))
    await writeFile(path.join(dir, 'pnpm-lock.yaml'), LOCKFIXTURE)

    const { manifest } = await collectBackup(home)
    const profile = manifest.inventory.find((item) => item.profile === 'desktop')
    assert.ok(profile)
    assert.equal(profile.bundles.length, 1)
    const followUps = manualFollowUps(manifest)
    assert.equal(followUps.length, 1)
    assert.equal(followUps[0].name, 'from-file')
    assert.equal(followUps[0].kind, 'file')
    // 换机提示会原样进工具/设置页的返回值 → 必须能过 JSON 往返。
    // 事故（2026-10-20）：这里带着 `undefined`，宿主判"value is not lossless JSON"，
    // 备份明明成功、工具却回一句 invalid output。
    assert.deepEqual(JSON.parse(JSON.stringify(followUps)), followUps, '换机提示必须是普通 JSON（不许有 undefined 字段）')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
