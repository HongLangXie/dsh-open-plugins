/**
 * 「检测 + 创建分支」的端到端测试。
 *
 * 用**真 git** 与**真裸仓库**（沙箱临时目录），因为这条路全是 git 行为：
 * 分支存在与否、创建分支、创建之后检测结论要跟着变。
 * 真去连 gitee 的测试不能进套件（慢、要令牌、对端会变）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { checkRemote, createBranch } from '../src/operations.js'
import { listRemoteBranches } from '../src/branches.js'
import { ensureRepo } from '../src/git.js'
import { workTreeDir } from '../src/settings.js'
// 测试自己起 git 子进程，同样要净化宿主注入的残缺 GIT_CONFIG_*（否则任何 git 命令都失败）。
import { sanitizeGitEnv } from '../src/git-env.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-check-'))

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: sanitizeGitEnv() })
}

/** 一个只有 `main` 一个空提交的裸仓库（当远端用）。 */
async function makeBareRepo() {
  const dir = await makeTmp()
  const bare = path.join(dir, 'backup.git')
  git(['init', '--bare', '-b', 'main', bare])
  const seed = path.join(dir, 'seed')
  await mkdir(seed, { recursive: true })
  git(['init', '-b', 'main'], seed)
  await writeFile(path.join(seed, 'README.md'), 'seed\n')
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], seed)
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'seed'], seed)
  git(['push', bare, 'main'], seed)
  return { url: `file:///${bare.replace(/\\/g, '/')}`, bare }
}

/** 假 DSH_HOME：一个 profile + 一份指向临时裸仓库的配置。 */
async function makeHome(url, branch) {
  const home = await makeTmp()
  const profile = path.join(home, 'profiles', 'desktop')
  await mkdir(profile, { recursive: true })
  await writeFile(path.join(profile, 'package.json'), JSON.stringify({ name: 'desktop', dependencies: {} }))
  await mkdir(path.join(home, 'git-backup'), { recursive: true })
  await writeFile(path.join(home, 'git-backup', 'settings.json'), JSON.stringify({ repoUrl: url, branch, profile: '' }))
  return home
}

/** 没有凭据服务的假 ctx：读令牌会返回 undefined（本地裸仓库本来也不需要令牌）。 */
const ctx = { get: () => undefined }

test('检测：分支存在 → branchExists 为真、没有 advice', async () => {
  const { url } = await makeBareRepo()
  const home = await makeHome(url, 'main')
  try {
    const result = await checkRemote(ctx, { dshHome: home })
    assert.equal(result.ok, true)
    assert.equal(result.value.reachable, true)
    assert.deepEqual(result.value.branches, ['main'])
    assert.equal(result.value.branchExists, true)
    assert.equal(result.value.advice, null, '分支存在就不该有"要不要创建"的问句')
    assert.equal(result.value.visibility.verdict, 'local', '本地裸仓库不涉及公开暴露')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('检测：分支不存在 → 如实说、并给出"要不要创建"的问句（这不是错误）', async () => {
  const { url } = await makeBareRepo()
  const home = await makeHome(url, 'not-yet')
  try {
    const result = await checkRemote(ctx, { dshHome: home })
    assert.equal(result.ok, true, '分支不存在不该是错误')
    assert.equal(result.value.branchExists, false)
    assert.match(result.value.advice, /还不存在/)
    assert.match(result.value.advice, /创建/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('检测：分支名不合法要单独报，不能伪装成"仓库连不上"', async () => {
  const { url } = await makeBareRepo()
  const home = await makeHome(url, '还不存在的分支')
  try {
    const result = await checkRemote(ctx, { dshHome: home })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'bad-branch', '分支名问题要报成 bad-branch，别推给"地址或令牌不对"')
    assert.match(result.error.message, /分支名不合法/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('创建分支：默认只出计划；apply 之后分支真的出现在远端，再检测结论就变了', async () => {
  const { url, bare } = await makeBareRepo()
  const home = await makeHome(url, 'office')
  try {
    // 只出计划时不动任何东西
    const planned = await createBranch(ctx, { dshHome: home })
    assert.equal(planned.ok, true)
    assert.equal(planned.value.applied, false)
    assert.match(planned.value.message, /计划/)
    assert.deepEqual(git(['branch', '--list', '--format=%(refname:short)'], bare).trim().split('\n'), ['main'], '还没创建')

    // 真的创建：用一次覆盖式备份
    const created = await createBranch(ctx, { dshHome: home, apply: true })
    assert.equal(created.ok, true)
    assert.equal(created.value.applied, true)
    assert.match(created.value.message, /已创建/)

    const branches = git(['branch', '--list', '--format=%(refname:short)'], bare).trim().split('\n').sort()
    assert.deepEqual(branches, ['main', 'office'], '分支应当已经在远端了')

    // 检测跟着变：现在说"存在"，且不再提示创建
    const after = await checkRemote(ctx, { dshHome: home })
    assert.equal(after.value.branchExists, true)
    assert.equal(after.value.advice, null)

    // 再想创建一次 → 明确拒绝，而不是又推一遍
    const again = await createBranch(ctx, { dshHome: home, apply: true })
    assert.equal(again.ok, false)
    assert.equal(again.error.code, 'branch-exists')
    assert.match(again.error.message, /已经存在/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('检测：仓库配错（地址不可达）→ 报 repo-unreachable，而不是崩', async () => {
  const home = await makeHome('https://example.invalid/nope.git', 'main')
  try {
    const result = await checkRemote(ctx, { dshHome: home })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'repo-unreachable')
    assert.match(result.error.message, /连不上|列不出/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('检测：还没配置时给出"缺什么"的提示，而不是去连一个空地址', async () => {
  const home = await makeTmp()
  try {
    await mkdir(path.join(home, 'profiles', 'desktop'), { recursive: true })
    const result = await checkRemote(ctx, { dshHome: home })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'not-configured')
    assert.match(result.error.message, /仓库地址|分支/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('branches.listRemoteBranches：走 origin 列分支（私有仓库靠仓上的令牌/应答脚本）', async () => {
  const { url } = await makeBareRepo()
  const home = await makeHome(url, 'main')
  try {
    const dir = workTreeDir(home, url)
    await ensureRepo({ dir, url, branch: 'main' })
    const listing = await listRemoteBranches({ dir })
    assert.equal(listing.ok, true)
    assert.deepEqual(listing.branches, ['main'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
