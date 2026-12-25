/**
 * 判定层的测试：白名单、分支、干净（**只作事实**）、check 结论（含**超时算未核**）、以及"读不到就是未核，不是违规"。
 * 全部只读，不起 git / 不起 pnpm（IO 一律从 `deps` 注入）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  checkBranches,
  checkWorkingTree,
  classifyWorkspaceEntries,
  classifyWorkspaceEntry,
  collectWorkspaceReport,
  isGeneratedRemoteMirror,
  isJunkName,
  parseCheckResult,
  summarizeFailure,
} from '../src/checks.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'charter-checks-'))

test('工作区根白名单：仓库目录（含 worktree）/ reference / AGENTS.md 都算合格', () => {
  const entries = [
    { name: 'deep-seek-harness-plug-in', isDirectory: true, isRepo: true },
    { name: 'wt-charter', isDirectory: true, isRepo: true }, // worktree 的 .git 是文件，同样是"仓库目录"
    { name: 'reference', isDirectory: true, isRepo: false },
    { name: 'AGENTS.md', isDirectory: false, isRepo: false },
    { name: '.gitignore', isDirectory: false, isRepo: false }, // 隐藏项是噪音，不当违规
  ]
  const verdict = classifyWorkspaceEntries(entries)
  assert.deepEqual(verdict.violations, [], '一条违规都不该有')
  assert.equal(verdict.allowed.length, entries.length)
})

test('违规分支：*.tmp* / 测试 venv / 一次性目录 / 白名单外的文件，各自成一条', () => {
  const cases = [
    [{ name: 'notes.tmp', isDirectory: false }, 'junk'],
    [{ name: 'scratch.tmp2', isDirectory: false }, 'junk'],
    [{ name: 'tmp-run', isDirectory: true }, 'junk'],
    [{ name: 'x-tmp', isDirectory: true }, 'junk'],
    [{ name: '.venv', isDirectory: true }, 'junk'],
    [{ name: 'venv', isDirectory: true }, 'junk'],
    [{ name: 'node_modules', isDirectory: true }, 'junk'],
    [{ name: 'scratch', isDirectory: true }, 'unexpected'],
    [{ name: 'notes.md', isDirectory: false }, 'unexpected'],
  ]
  for (const [entry, kind] of cases) {
    const verdict = classifyWorkspaceEntry(entry)
    assert.ok(verdict, `${entry.name} 应该被判违规`)
    assert.equal(verdict.kind, kind, `${entry.name} 的分档`)
    assert.ok(verdict.detail.includes(entry.name), '违规说明里要点名是哪个')
  }
  // 反例：这些不该被判违规
  assert.equal(classifyWorkspaceEntry({ name: 'AGENTS.md', isDirectory: false }), null)
  assert.equal(classifyWorkspaceEntry({ name: 'reference', isDirectory: true }), null)
  assert.equal(classifyWorkspaceEntry({ name: 'deep-seek-harness-plug-in', isDirectory: true, isRepo: true }), null)
})

test('一个目录不是 git 仓库、也不在白名单里 → 违规（一次性工作目录就是这么混进来的）', () => {
  const verdict = classifyWorkspaceEntry({ name: 'old-backup', isDirectory: true, isRepo: false })
  assert.equal(verdict?.kind, 'unexpected')
})

test('isJunkName：只认临时/一次性名字，正常名字不误伤', () => {
  for (const name of ['a.tmp', '.tmp', 'tmp-x', 'x-tmp', 'venv', 'build', 'node_modules']) {
    assert.equal(isJunkName(name), true, name)
  }
  for (const name of ['deep-seek-harness-plug-in', 'reference', 'AGENTS.md', 'wt-charter', 'template']) {
    assert.equal(isJunkName(name), false, name)
  }
})

test('分支：只有 master/work 合格；多出来的逐条点名', () => {
  assert.equal(checkBranches(['master', 'work']).ok, true)
  assert.equal(checkBranches(['master']).ok, true)
  assert.equal(checkBranches([]).ok, true, '空仓库（还没有分支）不算违规')
  const bad = checkBranches(['master', 'work', 'task/charter', 'task/charter', 'feature/x'])
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.extra, ['task/charter', 'feature/x'], '去重且保持顺序')
})

test('工作区干净：porcelain 有内容就是有改动，样本最多 3 条', () => {
  assert.equal(checkWorkingTree('').ok, true)
  assert.equal(checkWorkingTree('\n').ok, true)
  const dirty = checkWorkingTree(' M AGENTS.md\n?? tools/safe-commit.mjs\n M package.json\n M a\n M b\n')
  assert.equal(dirty.ok, false)
  assert.equal(dirty.count, 5)
  assert.equal(dirty.samples.length, 3, '样本要截断，别刷屏')
  assert.match(dirty.samples[0], /AGENTS\.md/)
})

test('check 结论：0 = 通过，非 0 = 违规，**超时 = 未核（不是通过）**', () => {
  const pass = parseCheckResult({ code: 0, stdout: '[check] 插件 7 个：0 个错误，0 个警告' })
  assert.equal(pass.status, 'pass')

  const fail = parseCheckResult({ code: 1, stdout: 'charter — 不合格\n  ✗ 缺少 README.md', stderr: '' })
  assert.equal(fail.status, 'fail')
  assert.match(fail.detail, /缺少 README\.md/)

  const timeout = parseCheckResult({ code: null, timedOut: true, stdout: '还在跑' })
  assert.equal(timeout.status, 'unchecked')
  assert.equal(timeout.reason, 'timeout')
  assert.match(timeout.detail, /未核/)

  const crashed = parseCheckResult({ spawnFailed: true, stderr: 'pnpm: not found' })
  assert.equal(crashed.status, 'unchecked')
  assert.equal(crashed.reason, 'spawn-failed')
})

test('summarizeFailure：挑最有用的一行（具体的违规行优先于总数行），并截断', () => {
  const detail = summarizeFailure('[check] 插件 7 个：2 个错误，1 个警告\n  ✗ x.js 有 700 行', '')
  assert.match(detail, /700 行/, '具体的违规行比总数行更有用')
  // 没有 ✗ 行时退回最后一行
  assert.equal(summarizeFailure('a\nb', ''), 'b')
  const long = summarizeFailure('', `E${'x'.repeat(300)}`)
  assert.ok(long.length <= 121, `太长了：${long.length}`)
})

test('summarizeFailure：**永不把"不拦截"的说明行当成失败原因**（2026-11-10 真机那次）', () => {
  // 真机原文：那次 `pnpm run check` 因为 **catalog 过期**（别人的会话改了插件没跑 catalog）而失败，
  // 报告却把这条明写"不拦截、也不逐条报"的行数统计当成了违规 —— 真正的原因一个字没露。
  const lineCount = '[check] 行数目标线 450 行：71 个服务端文件已过线 —— 不拦截、也不逐条报，它的用法是"下次往这些文件里加逻辑之前先拆"；清单看 `pnpm run lines`'
  const staleCatalog = '[catalog] 插件目录已过期：请跑 `pnpm run catalog` 后提交'
  const stdout = ['[check] 插件 31 个：0 个错误，13 个警告', lineCount, staleCatalog].join('\n')

  const detail = summarizeFailure(stdout, '')
  assert.match(detail, /插件目录已过期/, '要报真正的原因')
  assert.doesNotMatch(detail, /行数目标线/, '这条明说不拦截，永远不是失败原因')

  // 只有"不拦截"说明行 + pnpm 的失败尾巴时，宁可报 ELIFECYCLE，也不报那条统计
  const onlyExit = ['[check] 插件 31 个：0 个错误，13 个警告', lineCount, '[ELIFECYCLE] Command failed with exit code 1.'].join('\n')
  assert.match(summarizeFailure(onlyExit, ''), /ELIFECYCLE/)
  // 连失败尾巴都没有（比如脚本自己 exit 1）：退回最后一行，但仍跳过"不拦截"那条
  assert.doesNotMatch(summarizeFailure(`${lineCount}\n别的输出`, ''), /行数目标线/)
})

test('summarizeFailure：多条具体错误只报第一条并说清还有几条（一行不许被塞满）', () => {
  const detail = summarizeFailure('  ✗ a.js 缺少 README.md\n  ✗ b.js 有 700 行\n  ✗ c.js 没有导出 apply', '')
  assert.match(detail, /缺少 README\.md/, '第一条就是第一条')
  assert.match(detail, /等 3 条/, '还有几条要说出来，不能让人以为只有一条')
  // 「0 个错误」不算失败原因：有具体 ✗ 行时永远报具体那行
  const zeroSummary = '[check] 插件 7 个：0 个错误，3 个警告'
  assert.match(summarizeFailure(`${zeroSummary}\n  ✗ docs/设计/a.md 链接失效`, ''), /链接失效/)
})

test('汇总（真目录 + 假 git/假 check）：违规、未核、事实各就各位', async () => {
  const root = await makeTmp()
  try {
    await mkdir(path.join(root, 'deep-seek-harness-plug-in', '.git'), { recursive: true })
    await writeFile(path.join(root, 'deep-seek-harness-plug-in', 'package.json'), '{}\n', 'utf8')
    await mkdir(path.join(root, 'reference'), { recursive: true })
    await writeFile(path.join(root, 'AGENTS.md'), '# 入口\n', 'utf8')
    await writeFile(path.join(root, 'notes.md'), '临时笔记\n', 'utf8')
    await mkdir(path.join(root, 'venv'), { recursive: true })

    const report = await collectWorkspaceReport({
      root,
      settings: {},
      deps: {
        gitBranches: async () => ['master', 'work', 'task/charter'],
        gitStatusPorcelain: async () => ' M package.json\n',
        runCheckCommand: async () => ({ status: 'unchecked', reason: 'timeout', detail: '跑超时了（未核，**不算通过**）' }),
      },
    })

    const checks = report.violations.map((item) => item.check)
    assert.deepEqual(checks, ['工作区根', '工作区根', 'git 分支'], `实际：${JSON.stringify(report.violations)}`)
    assert.match(report.violations[0].detail, /notes\.md/)
    assert.match(report.violations[1].detail, /venv/)
    assert.match(report.violations[2].detail, /task\/charter/)
    assert.ok(!checks.includes('工作区干净'), '★ 有未提交改动不再算违规（2026-10-31 降噪）')
    assert.ok(report.facts.some((fact) => /未提交改动 1 处/.test(fact)), `未提交改动只作为一条事实：${JSON.stringify(report.facts)}`)
    assert.equal(report.unchecked.length, 1)
    assert.match(report.unchecked[0].detail, /未核/)
    assert.ok(report.facts.some((fact) => /工作区根/.test(fact)), '合格的部分也要有一条事实')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('合格的工作区：0 违规、0 未核，事实里有分支与 check', async () => {
  const root = await makeTmp()
  try {
    await mkdir(path.join(root, 'repo', '.git'), { recursive: true })
    await writeFile(path.join(root, 'repo', 'package.json'), '{}\n', 'utf8')
    await writeFile(path.join(root, 'AGENTS.md'), '# 入口\n', 'utf8')
    const report = await collectWorkspaceReport({
      root,
      settings: { allowedBranches: ['master', 'work'] },
      deps: {
        gitBranches: async () => ['master', 'work'],
        gitStatusPorcelain: async () => '',
        runCheckCommand: async () => ({ status: 'pass', detail: '0 错' }),
      },
    })
    assert.deepEqual(report.violations, [])
    assert.deepEqual(report.unchecked, [])
    assert.ok(report.facts.some((fact) => /分支 master\/work/.test(fact)))
    assert.ok(report.facts.some((fact) => /pnpm run check：0 错/.test(fact)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('读不到 = 未核，**不是违规**（不许凭猜报违规）', async () => {
  const boom = async () => {
    throw new Error('EACCES')
  }
  const report = await collectWorkspaceReport({
    root: 'C:/nope',
    settings: {},
    deps: { listEntries: boom, gitBranches: boom, gitStatusPorcelain: boom, runCheckCommand: boom },
  })
  assert.deepEqual(report.violations, [], '读不到不能算违规')
  const checks = report.unchecked.map((item) => item.check)
  assert.ok(checks.includes('工作区根'))
  assert.ok(checks.includes('git'))
  assert.ok(checks.includes('pnpm run check'))
})

test('runCheck:false 时明确记"未核（本次没跑）"，而不是悄悄算通过', async () => {
  const root = await makeTmp()
  try {
    const report = await collectWorkspaceReport({
      root,
      settings: { runCheck: false },
      deps: { listEntries: async () => [] },
    })
    const item = report.unchecked.find((entry) => entry.check === 'pnpm run check')
    assert.ok(item, '要出现在未核里')
    assert.match(item.detail, /没跑/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('repoDir 只盯指定的那个仓库目录', async () => {
  const root = await makeTmp()
  try {
    await mkdir(path.join(root, 'repo-a', '.git'), { recursive: true })
    await mkdir(path.join(root, 'repo-b', '.git'), { recursive: true })
    await writeFile(path.join(root, 'repo-a', 'package.json'), '{}\n', 'utf8')
    const seen = []
    const report = await collectWorkspaceReport({
      root,
      settings: { repoDir: 'repo-a', runCheck: false },
      deps: {
        gitBranches: async (dir) => {
          seen.push(path.basename(dir))
          return ['master']
        },
        gitStatusPorcelain: async () => '',
      },
    })
    assert.deepEqual(seen, ['repo-a'], 'repo-b 不该被查')
    assert.deepEqual(report.violations, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('生成型远端镜像（<DSH_HOME>/remote-workspaces/x + .remote-ssh.json）：0 违规，只记一条事实', async () => {
  const dshHome = await makeTmp()
  const root = path.join(dshHome, 'remote-workspaces', 'wmvahbz51lc5u')
  // 镜像根就是"远端仓库的内容"：没有外层仓库目录，也没有 `.git`（remote-ssh 按设计不同步它）。
  const mustNotRun = async () => {
    throw new Error('镜像工作区不该跑这一项')
  }
  try {
    await mkdir(path.join(root, 'app'), { recursive: true })
    await writeFile(path.join(root, 'go.mod'), 'module example\n', 'utf8')
    await writeFile(path.join(root, '.remote-ssh.json'), '{"remotePath":"~/repo"}\n', 'utf8')

    assert.equal(await isGeneratedRemoteMirror(root, dshHome), true, '位置 + 标记都命中 = 镜像')

    const report = await collectWorkspaceReport({
      root,
      settings: { rulesCount: 0 }, // 清单不是这条测试的事，别去读盘
      deps: {
        env: { DSH_HOME: dshHome },
        gitBranches: mustNotRun,
        gitStatusPorcelain: mustNotRun,
        runCheckCommand: mustNotRun,
      },
    })
    assert.deepEqual(report.violations, [], `镜像不该有违规：${JSON.stringify(report.violations)}`)
    assert.deepEqual(report.unchecked, [], '不适用 ≠ 未核（git / pnpm run check 都不该出现）')
    assert.ok(report.facts.some((fact) => /远端工作区镜像/.test(fact)), `要有一条事实：${JSON.stringify(report.facts)}`)
  } finally {
    await rm(dshHome, { recursive: true, force: true })
  }
})

test('同布局但不在 <DSH_HOME>/remote-workspaces/ 下：豁免不生效，照样报违规', async () => {
  const dshHome = await makeTmp()
  const root = await makeTmp()
  try {
    await mkdir(path.join(root, 'app'), { recursive: true })
    await writeFile(path.join(root, 'go.mod'), 'module example\n', 'utf8')
    await writeFile(path.join(root, '.remote-ssh.json'), '{}\n', 'utf8')

    assert.equal(await isGeneratedRemoteMirror(root, dshHome), false, '位置不对就不是镜像')
    // 镜像目录本身也不是"某个工作区根"
    assert.equal(await isGeneratedRemoteMirror(path.join(dshHome, 'remote-workspaces'), dshHome), false)

    const report = await collectWorkspaceReport({
      root,
      settings: { runCheck: false, rulesCount: 0 },
      deps: { env: { DSH_HOME: dshHome } },
    })
    const checks = report.violations.map((item) => item.check)
    assert.deepEqual(checks, ['工作区根', '工作区根'], `app/ 与 go.mod 都要报：${JSON.stringify(report.violations)}`)
    assert.ok(report.violations.some((item) => /go\.mod/.test(item.detail)), '白名单外的文件名要点名')
    assert.ok(!report.facts.some((fact) => /远端工作区镜像/.test(fact)), '豁免不许放宽')
    // 没有 `.git` 在这里仍是"未核"，不是豁免
    assert.ok(report.unchecked.some((item) => item.check === 'git'))
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(dshHome, { recursive: true, force: true })
  }
})
