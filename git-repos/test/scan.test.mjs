import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// 宿主可能注入"半套" GIT_CONFIG_*（有 COUNT/VALUE、没有 KEY），那会让任何 git 命令直接失败。
import { sanitizeGitEnv } from '../src/git-env.js'

import {
  classifyCode,
  discoverRepos,
  hasGitEntry,
  parseAheadBehind,
  parseStatusZ,
  readRepo,
  scanWorkspace,
  totalOf,
} from '../src/scan.js'

/** Windows 上临时目录可能刚写完还被占用，rm 会抛 EPERM；重试几次再放弃。 */
async function rmWithRetry(dir, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (i + 1)))
    }
  }
  // 最后一次仍失败就吞掉：清理失败不该让用例红（临时目录由系统回收）
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'git-repos-test-'))
  t.after(() => rmWithRetry(dir))
  return dir
}

function fakeRepo(root, name) {
  const dir = join(root, name)
  mkdirSync(join(dir, '.git'), { recursive: true })
  return dir
}

/** Real git is available on this machine; skip the git-dependent cases when it is not. */
function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', env: sanitizeGitEnv() })
    return true
  } catch {
    return false
  }
}

test('hasGitEntry accepts a .git directory and a worktree .git file', (t) => {
  const root = tempDir(t)
  const withDir = fakeRepo(root, 'a')
  const withFile = join(root, 'b')
  mkdirSync(withFile)
  writeFileSync(join(withFile, '.git'), 'gitdir: ../a/.git/worktrees/b\n')
  const neither = join(root, 'c')
  mkdirSync(neither)

  assert.equal(hasGitEntry(withDir), true)
  assert.equal(hasGitEntry(withFile), true)
  assert.equal(hasGitEntry(neither), false)
})

test('discoverRepos finds nested repositories and stops at each one', (t) => {
  const root = tempDir(t)
  const first = fakeRepo(root, 'proj-a')
  const second = fakeRepo(join(root, 'group'), 'proj-b')
  // Inside a repository: must NOT be reported as a second repository.
  fakeRepo(first, 'vendor-deps')
  const deep = join(second, 'libs', 'inner')
  mkdirSync(join(deep, '.git'), { recursive: true })

  const found = discoverRepos(root)
  assert.deepEqual(found.repos.sort(), [first, second].sort())
  assert.equal(found.truncated, false)
})

test('discoverRepos skips dependency and hidden directories', (t) => {
  const root = tempDir(t)
  fakeRepo(join(root, 'node_modules'), 'pkg')
  fakeRepo(join(root, '.hidden'), 'repo')
  const real = fakeRepo(root, 'real')

  const found = discoverRepos(root)
  assert.deepEqual(found.repos, [real])
})

test('discoverRepos honours maxDepth and maxRepos', (t) => {
  const root = tempDir(t)
  fakeRepo(join(root, 'a', 'b', 'c'), 'too-deep')
  const shallow = fakeRepo(root, 'shallow')

  const depthLimited = discoverRepos(root, { maxDepth: 1 })
  assert.deepEqual(depthLimited.repos, [shallow])
  assert.equal(depthLimited.truncated, true)

  const one = discoverRepos(root, { maxRepos: 1 })
  assert.equal(one.repos.length, 1)
  assert.equal(one.truncated, true)
})

test('parseStatusZ splits porcelain v1 -z records', () => {
  const raw = ' M src/a.js\0?? docs/b.md\0A  c.txt\0'
  assert.deepEqual(parseStatusZ(raw), [
    { code: ' M', path: 'src/a.js' },
    { code: '??', path: 'docs/b.md' },
    { code: 'A ', path: 'c.txt' },
  ])
  assert.deepEqual(parseStatusZ(''), [])
})

test('classifyCode puts each record in one bucket', () => {
  assert.equal(classifyCode(' M'), 'unstaged')
  assert.equal(classifyCode('M '), 'staged')
  assert.equal(classifyCode('MM'), 'staged')
  assert.equal(classifyCode('??'), 'untracked')
  assert.equal(classifyCode('UU'), 'conflicted')
  assert.equal(classifyCode('AA'), 'conflicted')
})

test('parseAheadBehind reads rev-list left-right counts', () => {
  assert.deepEqual(parseAheadBehind('3\t5\n'), { behind: 3, ahead: 5 })
  assert.deepEqual(parseAheadBehind('0 0'), { behind: 0, ahead: 0 })
  assert.equal(parseAheadBehind('fatal: no upstream'), null)
  assert.equal(parseAheadBehind(''), null)
})

test('totalOf sums counts and only counts repositories that diverge', () => {
  const totals = totalOf([
    { staged: 1, unstaged: 2, untracked: 3, conflicted: 0, changed: 6, ahead: 2, behind: 0, error: null },
    { staged: 0, unstaged: 0, untracked: 0, conflicted: 1, changed: 1, ahead: 0, behind: 0, error: 'x' },
  ])
  assert.deepEqual(totals, {
    repos: 2, changed: 7, staged: 1, unstaged: 2, untracked: 3, conflicted: 1,
    ahead: 1, behind: 0, failing: 1,
  })
})

test('scanWorkspace reports a non-directory root as a value, not a throw', async (t) => {
  const root = tempDir(t)
  const file = join(root, 'file.txt')
  writeFileSync(file, 'x')
  const value = await scanWorkspace(file)
  assert.equal(value.ok, false)
  assert.equal(value.reason, 'root-not-a-directory')
  assert.deepEqual(value.repos, [])
})

test('scanWorkspace reports an unreadable root as a value', async () => {
  const value = await scanWorkspace(join(tmpdir(), 'definitely-missing-' + Date.now()))
  assert.equal(value.ok, false)
  assert.equal(value.reason, 'root-unreadable')
})

test('readRepo reads branch and dirty counts from a real repository', async (t) => {
  if (!gitAvailable()) return t.skip('git is not installed')
  const root = tempDir(t)
  const repo = join(root, 'demo')
  mkdirSync(repo)
  execFileSync('git', ['init', '-q'], { cwd: repo, env: sanitizeGitEnv() })
  writeFileSync(join(repo, 'tracked.txt'), 'one\n')
  execFileSync('git', ['add', 'tracked.txt'], { cwd: repo, env: sanitizeGitEnv() })
  writeFileSync(join(repo, 'untracked.txt'), 'two\n')
  writeFileSync(join(repo, 'tracked.txt'), 'one changed\n')

  const row = await readRepo(repo, { root })
  assert.equal(row.error, null)
  assert.equal(row.relPath, 'demo')
  assert.ok(row.branch, 'branch should be resolved even on an unborn HEAD')
  assert.equal(row.untracked, 1)
  // `tracked.txt` is staged (A) AND edited again in the work tree (M): both
  // dimensions count, while `changed` counts entries (2 files).
  assert.equal(row.staged, 1)
  assert.equal(row.unstaged, 1)
  assert.equal(row.changed, 2)
  assert.ok(row.files.includes('untracked.txt'))
})

test('scanWorkspace finds every repository under a workspace that is not one', async (t) => {
  if (!gitAvailable()) return t.skip('git is not installed')
  const root = tempDir(t)
  for (const name of ['alpha', 'beta']) {
    const repo = join(root, name)
    mkdirSync(repo)
    execFileSync('git', ['init', '-q'], { cwd: repo, env: sanitizeGitEnv() })
    writeFileSync(join(repo, 'a.txt'), 'x\n')
  }
  const value = await scanWorkspace(root, { repoTimeoutMs: 8000 })
  assert.equal(value.ok, true)
  assert.equal(value.repos.length, 2)
  assert.equal(value.totals.repos, 2)
  assert.equal(value.totals.untracked, 2)
  assert.deepEqual(value.repos.map((repo) => repo.relPath).sort(), ['alpha', 'beta'])
})
