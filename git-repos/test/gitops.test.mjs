/**
 * Tests for `src/gitops.js`: the actionable half of git-repos.
 *
 * Every test builds a real throw-away repository under the OS temp directory —
 * a fake git would prove the argument strings, not the behaviour. Nothing here
 * touches the network: the one push / pull test only exercises the
 * `no-upstream` refusal, which returns before any remote is contacted.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// 宿主可能注入"半套" GIT_CONFIG_*（有 COUNT/VALUE、没有 KEY），那会让任何 git 命令直接失败。
import { sanitizeGitEnv } from '../src/git-env.js'

import {
  branchesOf,
  checkoutBranch,
  commitDiffOf,
  commitOf,
  createBranch,
  diffOf,
  discardPaths,
  logOf,
  pullUpstream,
  pushUpstream,
  stagePaths,
  statusOf,
  unstagePaths,
} from '../src/gitops.js'

// `gitops.js` spawns git without `-c user.name=...`, so it inherits this
// process's environment. Giving the identity here keeps every commit local to
// the test run and leaves the machine's git config untouched.
if (!process.env.GIT_AUTHOR_NAME) process.env.GIT_AUTHOR_NAME = 't'
if (!process.env.GIT_AUTHOR_EMAIL) process.env.GIT_AUTHOR_EMAIL = 't@example.com'
if (!process.env.GIT_COMMITTER_NAME) process.env.GIT_COMMITTER_NAME = 't'
if (!process.env.GIT_COMMITTER_EMAIL) process.env.GIT_COMMITTER_EMAIL = 't@example.com'

const SKIP = hasGit() ? false : 'git is not installed'

function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true, env: sanitizeGitEnv() })
    return true
  } catch {
    return false
  }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: sanitizeGitEnv() })
}

/** A repository with one commit: `a.txt` = "one\ntwo\n". */
function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gitops-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  git(root, ['init', '-q'])
  writeFileSync(join(root, 'a.txt'), 'one\ntwo\n')
  git(root, ['add', '-A'])
  git(root, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init'])
  return root
}

test('statusOf: a new file moves from untracked to staged, and unstagePaths puts it back', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  writeFileSync(join(root, 'b.txt'), 'hello\n')

  let state = await statusOf(root)
  assert.equal(state.ok, true)
  assert.deepEqual(state.untracked.map((row) => row.path), ['b.txt'])
  assert.equal(state.staged.length, 0)
  assert.equal(state.upstream, null)
  assert.equal(state.ahead, 0)
  assert.equal(state.behind, 0)
  assert.ok(typeof state.branch === 'string' && state.branch.length > 0, 'a branch name must be reported')
  assert.equal(state.detached, false)

  const staged = await stagePaths(root, ['b.txt'])
  assert.equal(staged.ok, true)
  state = await statusOf(root)
  assert.deepEqual(state.staged.map((row) => row.path), ['b.txt'])
  assert.equal(state.untracked.length, 0)

  const unstaged = await unstagePaths(root, ['b.txt'])
  assert.equal(unstaged.ok, true)
  state = await statusOf(root)
  assert.deepEqual(state.untracked.map((row) => row.path), ['b.txt'])
  assert.equal(state.staged.length, 0)

  // An empty list means "unstage everything".
  await stagePaths(root, ['b.txt'])
  assert.equal((await unstagePaths(root, [])).ok, true)
  assert.equal((await statusOf(root)).staged.length, 0)
})

test('statusOf: a staged-and-edited file is in both arrays on purpose', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  writeFileSync(join(root, 'a.txt'), 'staged version\n')
  assert.equal((await stagePaths(root, ['a.txt'])).ok, true)
  writeFileSync(join(root, 'a.txt'), 'worktree version\n')

  const state = await statusOf(root)
  assert.ok(state.staged.some((row) => row.path === 'a.txt'), 'index side must be reported')
  assert.ok(state.unstaged.some((row) => row.path === 'a.txt'), 'worktree side must be reported too')
  assert.equal(state.staged.find((row) => row.path === 'a.txt').code[0], 'M')
})

test('commitOf / logOf / branchesOf agree on what just happened', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  writeFileSync(join(root, 'a.txt'), 'one\ntwo\nthree\n')
  assert.equal((await stagePaths(root, ['a.txt'])).ok, true)

  const committed = await commitOf(root, 'feat: x', false)
  assert.equal(committed.ok, true, JSON.stringify(committed))
  assert.match(committed.hash, /^[0-9a-f]{7,}$/)

  const log = await logOf(root, 5)
  assert.equal(log.ok, true)
  assert.ok(log.commits.length >= 2)
  assert.match(log.commits[0].subject, /feat: x/)
  assert.equal(log.commits[0].hash.startsWith(log.commits[0].short), true)
  assert.ok(log.commits[0].author.length > 0)
  assert.match(log.commits[0].date, /^\d{4}-\d{2}-\d{2}$/)

  const branches = await branchesOf(root)
  assert.equal(branches.ok, true)
  assert.ok(typeof branches.current === 'string' && branches.current.length > 0)
  const mine = branches.local.find((branch) => branch.current)
  assert.ok(mine, 'the current branch must be in the local list')
  assert.equal(mine.name, branches.current)
  assert.equal(mine.upstream, null)

  // The log limit is clamped, not trusted.
  assert.equal((await logOf(root, 0)).commits.length, 1)
  assert.equal((await logOf(root, 9999)).ok, true)
})

test('diffOf: tracked edit, missing path, untracked file, binary file', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)

  writeFileSync(join(root, 'a.txt'), 'one\ntwo\nthree\n')
  const tracked = await diffOf(root, 'a.txt', false)
  assert.equal(tracked.ok, true)
  assert.match(tracked.text, /^\+three$/m)
  assert.equal(tracked.truncated, false)
  assert.equal(tracked.binary, false)

  // A path git knows nothing about is an empty diff, not a throw.
  const missing = await diffOf(root, 'nope.txt', false)
  assert.equal(missing.ok, true)
  assert.equal(missing.text, '')

  // Untracked: git has no diff, so the file is read and rendered as all-add.
  writeFileSync(join(root, 'new.txt'), 'alpha\nbeta\n')
  const untracked = await diffOf(root, 'new.txt', false)
  assert.equal(untracked.ok, true)
  assert.match(untracked.text, /^\+\+\+ b\/new\.txt$/m)
  assert.match(untracked.text, /^\+alpha$/m)
  assert.match(untracked.text, /^\+beta$/m)

  writeFileSync(join(root, 'blob.bin'), Buffer.from([0, 1, 2, 0, 255]))
  const binary = await diffOf(root, 'blob.bin', false)
  assert.equal(binary.ok, true)
  assert.equal(binary.binary, true)
  assert.equal(binary.text, '')
})

test('diffOf truncates a diff larger than the 256000-byte cap', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  writeFileSync(join(root, 'a.txt'), 'x\n'.repeat(200_000))
  const big = await diffOf(root, 'a.txt', false)
  assert.equal(big.ok, true)
  assert.equal(big.truncated, true)
  assert.ok(big.text.length <= 256_000, 'text must respect the cap, got ' + big.text.length)
  assert.ok(big.text.length > 0, 'a truncated diff still shows its beginning')
})

test('discardPaths restores a tracked file and deletes a newly created one', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  writeFileSync(join(root, 'a.txt'), 'DIRTY\n')

  const restored = await discardPaths(root, ['a.txt'])
  assert.equal(restored.ok, true, JSON.stringify(restored))
  // Compare on normalized line endings: on Windows git's `core.autocrlf`
  // checkouts the file back as CRLF, which is still "the original content".
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'one\ntwo\n')

  // A new file has no copy to restore, so discarding it deletes it.
  writeFileSync(join(root, 'untracked.txt'), 'new\n')
  const removed = await discardPaths(root, ['untracked.txt'])
  assert.equal(removed.ok, true, JSON.stringify(removed))
  assert.deepEqual(removed.deleted, ['untracked.txt'])
  assert.equal(existsSync(join(root, 'untracked.txt')), false, 'the new file must be gone')

  // A new directory goes away with everything inside it.
  mkdirSync(join(root, 'newdir'), { recursive: true })
  writeFileSync(join(root, 'newdir', 'x.txt'), 'x\n')
  const dir = await discardPaths(root, ['newdir/'])
  assert.equal(dir.ok, true, JSON.stringify(dir))
  assert.equal(existsSync(join(root, 'newdir')), false, 'the new directory must be gone')

  // A file staged as new is unstaged first, then deleted.
  writeFileSync(join(root, 'staged-new.txt'), 's\n')
  await stagePaths(root, ['staged-new.txt'])
  const staged = await discardPaths(root, ['staged-new.txt'])
  assert.equal(staged.ok, true, JSON.stringify(staged))
  assert.equal(existsSync(join(root, 'staged-new.txt')), false, 'the staged new file must be gone')
  const after = await statusOf(root)
  assert.deepEqual(after.staged.map((row) => row.path), [], 'the index must not keep the deleted file')
})

test('diffOf lists a new directory instead of failing with not-a-file', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  mkdirSync(join(root, 'newdir', 'sub'), { recursive: true })
  writeFileSync(join(root, 'newdir', 'a.txt'), 'a\n')
  writeFileSync(join(root, 'newdir', 'sub', 'b.txt'), 'b\n')

  const listed = await diffOf(root, 'newdir/', false)
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.match(listed.text, /^\+\+\+ b\/newdir\/$/m)
  assert.match(listed.text, /^\+a\.txt$/m)
  assert.match(listed.text, /^\+sub\/b\.txt$/m)
})

test('paths outside the repository are refused before git sees them', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)

  const escape = await stagePaths(root, ['../escape'])
  assert.equal(escape.ok, false)
  assert.equal(escape.error, 'outside-repo')

  const absolute = await stagePaths(root, [join(root, 'a.txt')])
  assert.equal(absolute.ok, false)
  assert.equal(absolute.error, 'bad-path')

  const empty = await stagePaths(root, [])
  assert.equal(empty.ok, false)
  assert.equal(empty.error, 'bad-path')

  // The same guard holds on the read paths and on the other writers.
  assert.equal((await diffOf(root, '../a.txt', false)).error, 'outside-repo')
  assert.equal((await unstagePaths(root, ['..'])).error, 'outside-repo')
  assert.equal((await discardPaths(root, ['../a.txt'])).error, 'outside-repo')
})

test('commitOf refuses an empty message instead of asking git', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  writeFileSync(join(root, 'a.txt'), 'changed\n')
  await stagePaths(root, ['a.txt'])

  const empty = await commitOf(root, '   \n\t ', false)
  assert.equal(empty.ok, false)
  assert.equal(empty.error, 'empty-message')

  // Nothing was committed: the staged edit is still staged.
  assert.equal((await statusOf(root)).staged.length, 1)
})

test('checkoutBranch refuses a shell-looking name; createBranch + checkout work for a real one', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  const before = (await branchesOf(root)).current

  const injected = await checkoutBranch(root, 'bad name; rm -rf')
  assert.equal(injected.ok, false)
  assert.equal(injected.error, 'bad-branch')
  assert.equal((await branchesOf(root)).current, before, 'HEAD must not move for a refused name')

  const made = await createBranch(root, 'feat/x-1', false)
  assert.equal(made.ok, true, JSON.stringify(made))
  assert.ok((await branchesOf(root)).local.some((branch) => branch.name === 'feat/x-1'), 'branch must exist')

  const switched = await checkoutBranch(root, 'feat/x-1')
  assert.equal(switched.ok, true, JSON.stringify(switched))
  assert.equal((await branchesOf(root)).current, 'feat/x-1')

  // `checkout: true` creates and switches in one step.
  const created = await createBranch(root, 'feat/x-2', true)
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal((await branchesOf(root)).current, 'feat/x-2')

  assert.equal((await createBranch(root, '-x', false)).error, 'bad-branch')
})

test('commitDiffOf lists the files of a commit, or shows one file', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  const log = await logOf(root, 1)
  const { hash } = log.commits[0]

  const all = await commitDiffOf(root, hash, null)
  assert.equal(all.ok, true, JSON.stringify(all))
  assert.deepEqual(all.files.map((file) => file.path), ['a.txt'])
  assert.equal(all.files[0].add, 2)
  assert.equal(all.files[0].del, 0)
  assert.match(all.stat, /a\.txt/)

  const one = await commitDiffOf(root, hash, 'a.txt')
  assert.equal(one.ok, true, JSON.stringify(one))
  assert.match(one.text, /^\+one$/m)
  assert.equal(one.binary, false)

  assert.equal((await commitDiffOf(root, 'not a hash', null)).error, 'bad-hash')
  assert.equal((await commitDiffOf(root, hash, '../a.txt')).error, 'outside-repo')
})

test('pushUpstream / pullUpstream report no-upstream without touching the network', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  assert.equal((await statusOf(root)).upstream, null)

  const pushed = await pushUpstream(root)
  assert.equal(pushed.ok, false)
  assert.equal(pushed.error, 'no-upstream')

  const pulled = await pullUpstream(root)
  assert.equal(pulled.ok, false)
  assert.equal(pulled.error, 'no-upstream')
})

test('a directory that is not a repository is refused', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  const notRepo = await statusOf(join(root, 'missing'))
  assert.equal(notRepo.ok, false)
  assert.equal(notRepo.error, 'not-a-repo')
  assert.equal((await stagePaths(join(root, 'missing'), ['a.txt'])).error, 'not-a-repo')
  assert.equal((await statusOf('')).error, 'bad-repo')
})
