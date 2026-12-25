/**
 * Tests for `src/sync.js` against a real (local, bare) remote: no network, but
 * the same git commands and the same "incoming / outgoing / files" answer the
 * panel shows.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// 宿主可能注入"半套" GIT_CONFIG_*（有 COUNT/VALUE、没有 KEY），那会让任何 git 命令直接失败。
import { sanitizeGitEnv } from '../src/git-env.js'

import { parseCommitList, parseNameStatus, syncOf, upstreamDiffOf } from '../src/sync.js'

const SKIP = hasGit() ? false : 'git is not installed'

function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true, env: sanitizeGitEnv() })
    return true
  } catch {
    return false
  }
}

if (!process.env.GIT_AUTHOR_NAME) process.env.GIT_AUTHOR_NAME = 't'
if (!process.env.GIT_AUTHOR_EMAIL) process.env.GIT_AUTHOR_EMAIL = 't@example.com'
if (!process.env.GIT_COMMITTER_NAME) process.env.GIT_COMMITTER_NAME = 't'
if (!process.env.GIT_COMMITTER_EMAIL) process.env.GIT_COMMITTER_EMAIL = 't@example.com'

function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', windowsHide: true, env: sanitizeGitEnv() })
}

function commit(cwd, file, text, message) {
  writeFileSync(join(cwd, file), text)
  git(cwd, ['add', '-A'])
  git(cwd, ['commit', '-q', '-m', message])
}

/**
 * A bare "origin", a seed push, and two clones (a = ours, b = someone else).
 * @returns {{ base:string, ours:string, theirs:string }}
 */
function makeRemotePair(t) {
  const base = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const origin = join(base, 'origin.git')
  execFileSync('git', ['init', '--bare', '-q', origin], { windowsHide: true, env: sanitizeGitEnv() })
  const seed = join(base, 'seed')
  execFileSync('git', ['clone', '-q', origin, seed], { windowsHide: true, env: sanitizeGitEnv() })
  commit(seed, 'base.txt', 'base\n', 'base')
  git(seed, ['push', '-q', 'origin', 'HEAD:refs/heads/master'])
  git(seed, ['branch', '-q', '--set-upstream-to=origin/master', 'master'])
  const ours = join(base, 'ours')
  const theirs = join(base, 'theirs')
  execFileSync('git', ['clone', '-q', origin, ours], { windowsHide: true, env: sanitizeGitEnv() })
  execFileSync('git', ['clone', '-q', origin, theirs], { windowsHide: true, env: sanitizeGitEnv() })
  return { base, origin, ours, theirs }
}

test('parseCommitList and parseNameStatus read git output', () => {
  const list = parseCommitList(['abc1234\x1fsubject\x1fxie\x1f2026-11-20', 'def5678\x1fother\x1fteam\x1f2026-11-19'].join('\0') + '\0')
  assert.deepEqual(list.map((row) => row.short), ['abc1234', 'def5678'])
  assert.equal(list[0].subject, 'subject')
  assert.deepEqual(parseNameStatus('M\tREADME.md\nA\tsrc/new.js\n'), [
    { status: 'M', path: 'README.md' },
    { status: 'A', path: 'src/new.js' },
  ])
})

test('syncOf reports incoming / outgoing commits and the differing files', { skip: SKIP }, async (t) => {
  const { ours, theirs } = makeRemotePair(t)
  commit(ours, 'local.txt', 'local\n', 'local change')
  commit(theirs, 'remote.txt', 'remote\n', 'remote change')
  git(theirs, ['push', '-q', 'origin', 'HEAD:master'])

  const value = await syncOf(ours, { fetch: true })
  assert.equal(value.ok, true)
  assert.equal(value.fetched, true, 'the fetch must have run: ' + String(value.fetchError))
  assert.equal(value.upstream, 'origin/master')
  assert.equal(value.ahead, 1, 'one commit is not pushed yet')
  assert.equal(value.behind, 1, 'one commit arrived on the remote')
  assert.deepEqual(value.outgoing.map((row) => row.subject), ['local change'])
  assert.deepEqual(value.incoming.map((row) => row.subject), ['remote change'])
  assert.ok(value.files.some((row) => row.path === 'remote.txt' && row.status === 'A'), JSON.stringify(value.files))

  const diff = await upstreamDiffOf(ours, 'remote.txt')
  assert.equal(diff.ok, true, JSON.stringify(diff))
  assert.ok(diff.text.includes('+remote'), diff.text)
})

test('a repository without an upstream says so instead of failing', { skip: SKIP }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sync-solo-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  git(root, ['init', '-q'])
  commit(root, 'a.txt', 'a\n', 'init')

  const value = await syncOf(root, { fetch: true })
  assert.equal(value.ok, true)
  assert.equal(value.upstream, null)
  assert.deepEqual(value.outgoing, [])
  assert.deepEqual(value.files, [])
  assert.equal(value.fetched, false, 'nothing to fetch without an upstream')

  const diff = await upstreamDiffOf(root, 'a.txt')
  assert.equal(diff.ok, false)
  assert.equal(diff.error, 'no-upstream')
})

test('an unreachable remote is a soft fetch error, not a failed comparison', { skip: SKIP }, async (t) => {
  const { ours, base } = makeRemotePair(t)
  commit(ours, 'local.txt', 'local\n', 'local change')
  // Point origin at a path that cannot exist: fetch must fail, comparison must not.
  git(ours, ['remote', 'set-url', 'origin', join(base, 'missing.git')])

  const value = await syncOf(ours, { fetch: true })
  assert.equal(value.ok, true)
  assert.equal(value.fetched, false)
  assert.ok(value.fetchError.length > 0, 'the fetch failure must be reported as a value')
  assert.equal(value.upstream, 'origin/master', 'the last known upstream is still usable')
  assert.equal(value.ahead, 1, 'counts still come from the refs the repository already has')
})
