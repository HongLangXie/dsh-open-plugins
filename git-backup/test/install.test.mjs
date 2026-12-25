/**
 * 恢复的最后一步「把依赖真正装上」的测试。
 *
 * 全程用**注入的假 runner**：真跑 pnpm 的测试又慢又依赖网络，不能进套件。
 * 这里要断言的是"拼出来的命令与工作目录对不对"——那是这一层唯一的职责。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { installProfileDeps, resolveBundledPnpm } from '../src/install.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-install-'))

/** 记录调用的假 runner。 */
function fakeRun(result, calls = []) {
  return async (args, options) => {
    calls.push({ args, options })
    return result
  }
}

test('resolveBundledPnpm：在 dsh-runtimes/*/dependencies/pnpm/bin 下找到入口', async () => {
  const home = await makeTmp()
  try {
    const entry = path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
    await mkdir(path.dirname(entry), { recursive: true })
    await writeFile(entry, '// fake\n')

    const found = await resolveBundledPnpm(home)
    assert.ok(found, '应当找到自带的 pnpm')
    assert.equal(found.entry, entry)
    assert.equal(found.runtime, 'dsh-primary-runtime')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('resolveBundledPnpm：找不到时返回 undefined（让调用方决定，不在这里猜）', async () => {
  const home = await makeTmp()
  try {
    assert.equal(await resolveBundledPnpm(home), undefined)
    // 连 dsh-runtimes 都没有也不该抛
    assert.equal(await resolveBundledPnpm(path.join(home, 'nope')), undefined)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('installProfileDeps：用自带 pnpm、在 profile 目录里、跑 install', async () => {
  const home = await makeTmp()
  try {
    const entry = path.join(home, 'dsh-runtimes', 'rt', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
    await mkdir(path.dirname(entry), { recursive: true })
    await writeFile(entry, '// fake\n')
    const profileDir = path.join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })

    const calls = []
    const result = await installProfileDeps({
      profileDir,
      dshHome: home,
      nodePath: 'NODE',
      run: fakeRun({ code: 0, stdout: 'Done in 2.2s', stderr: '' }, calls),
    })

    assert.equal(result.ok, true)
    assert.equal(result.usedBundled, true, '必须优先用宿主自带的 pnpm，不用 PATH 上那个')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].args, ['NODE', entry, 'install'], '自带 pnpm 是 JS 入口，要用 node 跑')
    assert.equal(calls[0].options.cwd, profileDir, '工作目录必须是那个 profile')
    assert.equal(result.tail, 'Done in 2.2s')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('installProfileDeps：找不到自带 pnpm 时退化到 PATH 上的 pnpm，并如实标注', async () => {
  const home = await makeTmp()
  try {
    const profileDir = path.join(home, 'profiles', 'web')
    await mkdir(profileDir, { recursive: true })
    const calls = []
    const result = await installProfileDeps({
      profileDir,
      dshHome: home,
      run: fakeRun({ code: 0, stdout: '', stderr: '' }, calls),
    })
    assert.deepEqual(calls[0].args, ['pnpm', 'install'])
    assert.equal(result.usedBundled, false, '不能假装用的是自带那个')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('installProfileDeps：安装失败**不抛异常**，把退出码与输出尾巴交回去', async () => {
  const home = await makeTmp()
  try {
    const profileDir = path.join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    const result = await installProfileDeps({
      profileDir,
      nodePath: 'NODE',
      pnpmEntry: '/fake/pnpm.cjs',
      run: fakeRun({ code: 1, stdout: 'ERR_PNPM_NO_MATCHING_VERSION', stderr: 'boom' }),
    })
    assert.equal(result.ok, false, '失败要如实报，不能吞')
    assert.equal(result.code, 1)
    assert.match(result.tail, /ERR_PNPM_NO_MATCHING_VERSION/)
    assert.match(result.tail, /boom/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('installProfileDeps：输出很长时只留尾巴（pnpm 的进度条对使用者没用）', async () => {
  const home = await makeTmp()
  try {
    const profileDir = path.join(home, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    const long = Array.from({ length: 40 }, (_, i) => `行 ${i + 1}`).join('\n')
    const result = await installProfileDeps({
      profileDir,
      nodePath: 'NODE',
      pnpmEntry: '/fake/pnpm.cjs',
      run: fakeRun({ code: 0, stdout: long, stderr: '' }),
    })
    const lines = result.tail.split('\n')
    assert.equal(lines.length, 12, '只留最后 12 行')
    assert.equal(lines.at(-1), '行 40')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('installProfileDeps：不给 profileDir 直接报错（别去装一个"不知道哪"的目录）', async () => {
  await assert.rejects(() => installProfileDeps({}), /需要 profileDir/)
})

test('profilesInTree：从备份树的文件键推出有哪些 profile', async () => {
  const { profilesInTree } = await import('../src/operations.js')
  const files = new Map([
    ['profile/desktop/package.json', Buffer.from('{}')],
    ['profile/web/cordis.patch.yml', Buffer.from('[]')],
    ['profile/desktop/pnpm-lock.yaml', Buffer.from('')],
    ['manifest.json', Buffer.from('{}')],
    ['sessions/x/y/session.jsonl.zstd', Buffer.from('')],
  ])
  assert.deepEqual(profilesInTree({ files }), ['desktop', 'web'])
  assert.deepEqual(profilesInTree({ files: new Map() }), [])
  assert.deepEqual(profilesInTree(undefined), [], '没有树也不能崩')
})

test('installRestoredProfiles：对树里每个 profile 各跑一次安装，工作目录各自正确', async () => {
  const { installRestoredProfiles } = await import('../src/operations.js')
  const home = await makeTmp()
  try {
    const entry = path.join(home, 'dsh-runtimes', 'rt', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
    await mkdir(path.dirname(entry), { recursive: true })
    await writeFile(entry, '// fake\n')

    const files = new Map([
      ['profile/desktop/package.json', Buffer.from('{}')],
      ['profile/web/package.json', Buffer.from('{}')],
    ])
    const calls = []
    const installs = await installRestoredProfiles({
      dshHome: home,
      tree: { files },
      run: fakeRun({ code: 0, stdout: 'ok', stderr: '' }, calls),
    })

    assert.deepEqual(installs.map((item) => item.profile), ['desktop', 'web'])
    assert.equal(calls.length, 2, '每个 profile 各一次')
    assert.equal(calls[0].options.cwd, path.join(home, 'profiles', 'desktop'))
    assert.equal(calls[1].options.cwd, path.join(home, 'profiles', 'web'))
    for (const install of installs) {
      assert.equal(install.ok, true)
      assert.equal(install.usedBundled, true, '应当用宿主自带的 pnpm')
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
