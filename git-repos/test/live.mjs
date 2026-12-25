/**
 * Live check (opt-in): run the real thing against the real machine.
 *
 * Skipped by default so `pnpm run test` never needs a network or an SSH host.
 * Turn it on explicitly:
 *
 *   # local workspaces only
 *   GIT_REPOS_LIVE=1 node --test test/live.mjs
 *
 *   # plus one remote workspace (path of its local mirror directory)
 *   GIT_REPOS_LIVE=1 GIT_REPOS_LIVE_REMOTE=C:\Users\me\.dsh\remote-workspaces\wmxxxx \
 *     node --test test/live.mjs
 *
 * Every write happens inside a throw-away repository that is removed at the
 * end; user repositories are only ever read.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

// 宿主可能注入"半套" GIT_CONFIG_*（有 COUNT/VALUE、没有 KEY），那会让任何 git 命令直接失败。
import { sanitizeGitEnv } from '../src/git-env.js'

import { graphOf, layoutCommits } from '../src/graph.js'
import { syncOf } from '../src/sync.js'
import { readRemoteMarker } from '../src/remote.js'

const LIVE = process.env.GIT_REPOS_LIVE === '1'
const SKIP = LIVE ? false : 'set GIT_REPOS_LIVE=1 to run the live checks'
const LOCAL = resolve(process.env.GIT_REPOS_LIVE_LOCAL ?? join(import.meta.dirname, '..', '..', '..'))
const REMOTE = process.env.GIT_REPOS_LIVE_REMOTE ? resolve(process.env.GIT_REPOS_LIVE_REMOTE) : ''

function report(label, value) {
  console.log(`[live] ${label}: ${JSON.stringify(value)}`)
}

test('local: graph and sync answer for the repository this plugin lives in', { skip: SKIP }, async () => {
  const started = Date.now()
  const graph = await graphOf(LOCAL, 40)
  assert.equal(graph.ok, true, JSON.stringify(graph))
  assert.ok(graph.commits.length > 0)
  const rows = layoutCommits(graph.commits)
  assert.equal(rows.length, graph.commits.length)
  const width = rows.reduce((max, row) => Math.max(max, row.width), 0)
  report('local graph', { commits: rows.length, lanes: width, ms: Date.now() - started })

  const sync = await syncOf(LOCAL, { fetch: true })
  assert.equal(sync.ok, true, JSON.stringify(sync))
  report('local sync', {
    upstream: sync.upstream, ahead: sync.ahead, behind: sync.behind,
    fetched: sync.fetched, fetchError: sync.fetchError,
    outgoing: sync.outgoing.length, incoming: sync.incoming.length, files: sync.files.length,
  })
  if (sync.upstream !== null) assert.ok(Array.isArray(sync.files))
})

test('local: a repository without an upstream is not an error', { skip: SKIP }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-git-live-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const { execFileSync } = await import('node:child_process')
  const git = (args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, windowsHide: true, env: sanitizeGitEnv() })
  git(['init', '-q'])
  writeFileSync(join(root, 'a.txt'), 'a\n')
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'init'])

  const sync = await syncOf(root, { fetch: true })
  assert.equal(sync.ok, true)
  assert.equal(sync.upstream, null)
  assert.equal(sync.fetched, false)

  const graph = await graphOf(root, 10)
  assert.equal(graph.ok, true)
  assert.equal(graph.commits.length, 1)
})

test('remote: a remote workspace scans, graphs and compares over SSH', { skip: SKIP || REMOTE === '' ? 'set GIT_REPOS_LIVE_REMOTE to a remote mirror directory' : false }, async () => {
  const marker = readRemoteMarker(REMOTE)
  assert.ok(marker, 'the path must carry .remote-ssh.json')
  report('remote target', { host: marker.info.host, remotePath: marker.remotePath })

  const graphStarted = Date.now()
  const graph = await graphOf(REMOTE, 40)
  assert.equal(graph.ok, true, JSON.stringify(graph))
  assert.ok(graph.commits.length > 0)
  report('remote graph', { commits: graph.commits.length, ms: Date.now() - graphStarted })

  const syncStarted = Date.now()
  const sync = await syncOf(REMOTE, { fetch: true })
  assert.equal(sync.ok, true, JSON.stringify(sync))
  report('remote sync', {
    upstream: sync.upstream, ahead: sync.ahead, behind: sync.behind,
    fetched: sync.fetched, fetchError: sync.fetchError,
    outgoing: sync.outgoing.length, incoming: sync.incoming.length, files: sync.files.length,
    ms: Date.now() - syncStarted,
  })
  // A fetch that the host refuses is a soft failure: the comparison still answers.
  if (sync.upstream !== null) assert.equal(typeof sync.ahead, 'number')
})
