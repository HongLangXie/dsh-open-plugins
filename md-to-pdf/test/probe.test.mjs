/**
 * Path probing (`src/probe.js`).
 *
 * Two things are pinned here, and both exist because of a real failure mode:
 *
 * 1. **The search order and the expansion of `*` segments.** The two external
 *    programs are located by pattern (the runtime directory names differ per
 *    installation), so the patterns themselves are the behaviour.
 * 2. **A failed probe must be diagnosable.** "找不到" tells the user nothing;
 *    `describeProbe` has to list every source and every path tried, and name the
 *    environment variable that overrides them. That output is what turns
 *    "conversion failed" into a fixable message.
 *
 * The fixtures are real directories built under the OS temp directory, so the
 * discovery logic is exercised against the filesystem rather than a mock.
 *
 * Run: node --test test/probe.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  LIBREOFFICE_ENV_VAR,
  PYTHON_ENV_VAR,
  describeProbe,
  discoverInstalls,
  expandPattern,
  installRoots,
  libreofficeCandidates,
  locate,
  probeEnvironment,
  pythonCandidates,
} from '../src/probe.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'md-to-pdf-probe-'))

/** Build a fake DSH installation: the two programs plus a Node executable. */
async function makeInstall(root) {
  const nodeBin = path.join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin')
  const python = path.join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe')
  const cli = path.join(root, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules',
    '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js')
  await mkdir(nodeBin, { recursive: true })
  await mkdir(path.dirname(python), { recursive: true })
  await mkdir(path.dirname(cli), { recursive: true })
  const node = path.join(nodeBin, 'node.exe')
  await writeFile(node, '')
  await writeFile(python, '')
  await writeFile(cli, '')
  return { node, python, cli }
}

test('expandPattern：`*` 段按目录展开，静态段原样拼接', async () => {
  const root = await makeTmp()
  try {
    await mkdir(path.join(root, 'a', 'one'), { recursive: true })
    await mkdir(path.join(root, 'a', 'two'), { recursive: true })
    await writeFile(path.join(root, 'a', 'one', 'x.exe'), '')

    const expanded = await expandPattern(path.join(root, 'a', '*', 'x.exe'))
    assert.deepEqual(expanded.sort(), [
      path.join(root, 'a', 'one', 'x.exe'),
      path.join(root, 'a', 'two', 'x.exe'),
    ].sort())

    // 没有 `*` 时就是它自己（不做存在性判断，存在性由 locate 管）
    assert.deepEqual(await expandPattern(path.join(root, 'nope', 'x')), [path.join(root, 'nope', 'x')])
    // 目录不存在 → 展开成空，而不是抛错
    assert.deepEqual(await expandPattern(path.join(root, 'missing', '*', 'x')), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('installRoots：从 Node 可执行文件往上认出安装根（那下面必须有 resources/）', async () => {
  const root = await makeTmp()
  try {
    const install = path.join(root, 'inst')
    const { node } = await makeInstall(install)
    const roots = await installRoots(node)
    assert.equal(roots.length, 1, '应当认出唯一一个安装根')
    assert.equal(roots[0].root, install)
    assert.equal(roots[0].resources, path.join(install, 'resources'))

    // 一个不在 DSH 布局里的 Node（例如系统 node）不该认出任何根
    assert.deepEqual(await installRoots(path.join(root, 'elsewhere', 'bin', 'node.exe')), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('探测优先级：设置里指定的路径 > 环境变量 > 安装目录', async () => {
  const root = await makeTmp()
  try {
    const install = path.join(root, 'inst')
    const { node, python } = await makeInstall(install)
    const home = path.join(root, 'home')
    await mkdir(home, { recursive: true })

    // 只有安装目录里有 → 从安装目录找到
    const byInstall = await locate(await pythonCandidates({ dshHome: home, env: {}, execPath: node }))
    assert.equal(byInstall.ok, true)
    assert.equal(byInstall.path, python)
    assert.equal(byInstall.source, 'DSH installation')

    // 设置里给了就优先用它
    const bySettings = await locate(await pythonCandidates({
      dshHome: home, env: {}, execPath: node, pythonPath: path.join(root, 'custom-python.exe'),
    }))
    // 这个自定义路径不存在 → 继续往下找，最终仍找到安装目录里那个（"给错了不致命"）
    assert.equal(bySettings.ok, true)
    assert.equal(bySettings.path, python)
    assert.equal(bySettings.tried[0].source, 'settings', '设置里给的路径要排在第一位')

    // 环境变量优先于安装目录
    const env = { [PYTHON_ENV_VAR]: path.join(root, 'env-python.exe') }
    const candidates = await pythonCandidates({ dshHome: home, env, execPath: node })
    const fromEnv2 = candidates.find((item) => item.pattern === path.join(root, 'env-python.exe'))
    assert.ok(fromEnv2, '环境变量给的那条必须进候选表')
    assert.match(fromEnv2.source, new RegExp(PYTHON_ENV_VAR))
    assert.ok(
      candidates.indexOf(fromEnv2) < candidates.findIndex((item) => item.source === 'DSH installation'),
      '环境变量要排在安装目录之前',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('<DSH_HOME>/dsh-runtimes 里的 Python 也要能找到（另一台机器上的布局）', async () => {
  const root = await makeTmp()
  try {
    const home = path.join(root, 'home')
    const python = path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe')
    await mkdir(path.dirname(python), { recursive: true })
    await writeFile(python, '')

    const result = await locate(await pythonCandidates({
      dshHome: home, env: {}, execPath: path.join(root, 'no-such-node', 'node.exe'),
    }))
    assert.equal(result.ok, true)
    assert.equal(result.path, python)
    assert.equal(result.source, 'DSH_HOME dsh-runtimes')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('LibreOffice Kit CLI 与 Node 都从安装目录里找到', async () => {
  const root = await makeTmp()
  try {
    const install = path.join(root, 'inst')
    const { node, cli } = await makeInstall(install)
    const home = path.join(root, 'home')
    await mkdir(home, { recursive: true })

    const result = await locate(await libreofficeCandidates({
      dshHome: home, profileDir: '', env: {}, execPath: node,
    }))
    assert.equal(result.ok, true)
    assert.equal(result.path, cli)

    const environment = await probeEnvironment({
      dshHome: home, profileDir: '', env: {}, execPath: node, discover: false,
    })
    assert.equal(environment.python.ok, true)
    assert.equal(environment.libreoffice.ok, true)
    assert.equal(environment.node, node)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('兜底发现：从驱动器根往下找 DSH 安装（只在便宜来源都失败后才跑，且有界）', async () => {
  const root = await makeTmp()
  try {
    // 造两个安装：一个直接躺在驱动器根下，一个再深一层
    const shallow = path.join(root, 'DeepSeekHarness')
    const deep = path.join(root, 'Vendor', 'DeepSeekHarness')
    await makeInstall(shallow)
    await makeInstall(deep)
    // 一个像安装但不是的目录（有 resources/ 但没有 app.asar.unpacked/dsh）
    await mkdir(path.join(root, 'Decoy', 'resources'), { recursive: true })

    const found = await discoverInstalls({ driveRoots: [root] })
    assert.deepEqual(found.sort(), [shallow, deep].sort())
    assert.ok(!found.includes(path.join(root, 'Decoy')), '只有 resources/app.asar.unpacked/dsh 齐全才算安装')

    // 有界：把上限压到 1，就只能返回最多一个
    assert.ok((await discoverInstalls({ driveRoots: [root], maxDirs: 1 })).length <= 1)

    // 驱动器不存在 → 空数组，不抛错
    assert.deepEqual(await discoverInstalls({ driveRoots: [path.join(root, 'no-such-drive')] }), [])

    // 端到端：便宜来源全都指不到时，靠发现把两个程序都找出来
    const probe = await probeEnvironment({
      dshHome: path.join(root, 'empty-home'),
      profileDir: '',
      env: {},
      execPath: path.join(root, 'system-node', 'node.exe'),
      discovery: { driveRoots: [root] },
    })
    assert.equal(probe.discovered.length, 2, '两个安装都要被认出来')
    assert.equal(probe.python.ok, true, '靠发现找到 Python')
    // 两个安装里都有 Python，谁先被读到都算对；但必须是这两个之一
    const expectedPython = [shallow, deep].map((install) =>
      path.join(install, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe'))
    assert.ok(expectedPython.includes(probe.python.path), `发现的 Python 应当是 ${expectedPython.join(' 或 ')}，实际 ${probe.python.path}`)
    assert.equal(probe.libreoffice.ok, true, '靠发现找到 LibreOffice Kit CLI')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('discover: false 时完全不做兜底搜索（"找不到"才是确定的）', async () => {
  const root = await makeTmp()
  try {
    const install = path.join(root, 'DeepSeekHarness')
    await makeInstall(install)
    const probe = await probeEnvironment({
      dshHome: path.join(root, 'empty-home'),
      profileDir: '',
      env: {},
      execPath: path.join(root, 'system-node', 'node.exe'),
      discover: false,
      discovery: { driveRoots: [root] },
    })
    assert.equal(probe.discovered.length, 0)
    assert.equal(probe.python.ok, false)
    assert.equal(probe.libreoffice.ok, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('探测失败时给的是**可诊断的错误**：列出了每个来源、每个展开到的路径、以及怎么修', async () => {
  const root = await makeTmp()
  try {
    const home = path.join(root, 'empty-home')
    await mkdir(home, { recursive: true })
    const result = await locate(await pythonCandidates({
      dshHome: home, env: {}, execPath: path.join(root, 'nowhere', 'node.exe'),
    }))

    assert.equal(result.ok, false)
    assert.equal(result.path, null)
    assert.ok(result.tried.length >= 2, '至少要把 DSH_HOME 与安装目录两个来源都列出来')

    const message = describeProbe('Python（带 python-docx 的那个）', result, PYTHON_ENV_VAR, 'pythonPath')
    assert.match(message, /没有找到/)
    assert.match(message, /已按顺序尝试/)
    // 每个来源与它的模式都要出现在话里 —— 否则用户不知道去哪儿找
    for (const item of result.tried) {
      assert.ok(message.includes(item.pattern), `错误信息里必须出现试过的模式：${item.pattern}`)
    }
    assert.match(message, new RegExp(PYTHON_ENV_VAR), '要告诉用户可以用环境变量覆盖')
    // 没有设置页了：第一出路是让会话照这段装，最后一出路才是改文件
    assert.match(message, /让 dsh 装/, '缺东西时第一条修法是"把这段贴给会话让它装"')
    assert.match(message, /没有设置页/, '要说清这插件没有设置页，改的是 settings.json')
    assert.match(message, /pythonPath/, '要给出手工指定的那个字段名')
    assert.match(message, /DSH 运行时自带/, '要说清这不是"缺依赖"')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('LibreOffice 探测失败的提示里带的是它自己的环境变量名', async () => {
  const root = await makeTmp()
  try {
    const result = await locate(await libreofficeCandidates({
      dshHome: path.join(root, 'h'), profileDir: '', env: {}, execPath: path.join(root, 'x', 'node.exe'),
    }))
    assert.equal(result.ok, false)
    const message = describeProbe('LibreOffice Kit CLI', result, LIBREOFFICE_ENV_VAR)
    assert.match(message, new RegExp(LIBREOFFICE_ENV_VAR))
    assert.ok(!message.includes(PYTHON_ENV_VAR), '别把 Python 的变量名和它对调')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
