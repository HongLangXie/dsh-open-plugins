/**
 * Tests for `src/graph.js`: the lane layout (pure) and the real `git log`
 * parsing on a throw-away repository that actually contains a merge.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// 宿主可能注入"半套" GIT_CONFIG_*（有 COUNT/VALUE、没有 KEY），那会让任何 git 命令直接失败。
import { sanitizeGitEnv } from '../src/git-env.js'

import { graphOf, layoutCommits, parseGraphLog, parseRefs } from '../src/graph.js'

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

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-graph-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  git(root, ['init', '-q'])
  const commit = (file, text, message) => {
    writeFileSync(join(root, file), text)
    git(root, ['add', '-A'])
    git(root, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message])
  }
  commit('base.txt', 'base\n', 'base')
  git(root, ['checkout', '-q', '-b', 'feature'])
  commit('feature.txt', 'feature\n', 'feature work')
  git(root, ['checkout', '-q', 'master'])
  commit('main.txt', 'main\n', 'main work')
  git(root, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'merge', '--no-ff', '-q', 'feature', '-m', 'merge feature'])
  return root
}

test('parseRefs splits decorations into names', () => {
  assert.deepEqual(parseRefs('HEAD -> work, origin/work, tag: v1'), ['HEAD -> work', 'origin/work', 'tag: v1'])
  assert.deepEqual(parseRefs(''), [])
})

test('parseGraphLog reads fields and drops a truncated tail', () => {
  const record = (hash, parents, refs, subject, body) => [hash, parents, 'dev', '2026-11-20', refs, subject, body].join('\x1f')
  const stdout = [
    record('a'.repeat(40), 'b'.repeat(40) + ' ' + 'c'.repeat(40), 'HEAD -> work, origin/work', 'merge', 'body line'),
    record('b'.repeat(40), 'c'.repeat(40), '', 'base', ''),
  ].join('\0')
  const commits = parseGraphLog(stdout + '\0')
  assert.equal(commits.length, 2)
  assert.equal(commits[0].short, 'aaaaaaa')
  assert.deepEqual(commits[0].parents, ['b'.repeat(40), 'c'.repeat(40)])
  assert.deepEqual(commits[0].refs, ['HEAD -> work', 'origin/work'])
  assert.equal(commits[0].subject, 'merge')
  assert.equal(commits[1].refs.length, 0)
  // A truncated read ends mid-record; that tail must not become a commit.
  assert.equal(parseGraphLog(stdout, true).length, 1)
})

test('layoutCommits keeps a linear history in one lane', () => {
  const rows = layoutCommits([
    { hash: 'c', short: 'c', parents: ['b'] },
    { hash: 'b', short: 'b', parents: ['a'] },
    { hash: 'a', short: 'a', parents: [] },
  ])
  assert.deepEqual(rows.map((r) => r.lane), [0, 0, 0])
  assert.deepEqual(rows[0].parents, [0])
  assert.deepEqual(rows[0].verticals, [0])
  assert.deepEqual(rows[2].verticals, [])
  assert.equal(rows[0].width, 1)
})

test('layoutCommits opens a lane for the second parent and merges it back', () => {
  const rows = layoutCommits([
    { hash: 'm', short: 'm', parents: ['a', 'b'] },
    { hash: 'a', short: 'a', parents: ['c'] },
    { hash: 'b', short: 'b', parents: ['c'] },
    { hash: 'c', short: 'c', parents: [] },
  ])
  assert.equal(rows[0].lane, 0)
  assert.deepEqual(rows[0].parents, [0, 1], 'the merge commit continues in lane 0 and opens lane 1')
  assert.equal(rows[2].lane, 1, 'the second branch lives in the extra lane')
  assert.deepEqual(rows[3].merges, [1], 'both parents converge on c: lane 1 ends there')
  assert.equal(rows[3].lane, 0)
  assert.equal(rows[0].width, 2)
  for (const row of rows) assert.equal(row.width, 2, 'the gutter width is stable per graph')
})

test('layoutCommits survives a missing parent and an octopus merge', () => {
  const rows = layoutCommits([
    { hash: 'o', short: 'o', parents: ['a', 'b', 'c'] },
    { hash: 'a', short: 'a', parents: [] },
    { hash: 'b', short: 'b', parents: [] },
    { hash: 'c', short: 'c', parents: [] },
  ])
  assert.deepEqual(rows[0].parents, [0, 1, 2])
  assert.equal(rows[0].width, 3)
  // Parents never seen again simply leave their columns empty.
  assert.deepEqual(layoutCommits([{ hash: 'x', short: 'x', parents: ['gone'] }])[0].parents, [0])
})

test('graphOf reads a real merge commit with --all', { skip: SKIP }, async (t) => {
  const root = makeRepo(t)
  const value = await graphOf(root, 10)
  assert.equal(value.ok, true)
  assert.ok(value.commits.length >= 4)
  const merge = value.commits.find((commit) => commit.parents.length === 2)
  assert.ok(merge, 'the merge commit must have two parents')
  assert.ok(value.commits.every((commit) => typeof commit.author === 'string'))
  assert.ok(value.commits[0].refs.some((ref) => ref.includes('HEAD')), 'the current branch is decorated')

  const graph = { ok: true, commits: value.commits, rows: layoutCommits(value.commits) }
  assert.equal(graph.rows.length, graph.commits.length)
  const mergeRow = graph.rows.find((row) => row.hash === merge.hash)
  assert.equal(mergeRow.parents.length, 2)
})
