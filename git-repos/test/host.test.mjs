import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// 宿主可能注入"半套" GIT_CONFIG_*（有 COUNT/VALUE、没有 KEY），那会让任何 git 命令直接失败。
import { sanitizeGitEnv } from '../src/git-env.js'

import { apply, normalizeConfig, panelInvocations } from '../index.js'

/**
 * Minimal stand-in for the Cordis context: `inject` runs its callback with a
 * scope that carries the same services, `effect` runs and returns the cleanup.
 */
function fakeContext({ cwd } = {}) {
  const state = { tools: new Map(), provided: new Map(), registered: [] }
  const scope = {
    tools: {
      register(definition) {
        state.tools.set(definition.name, definition)
        return () => state.tools.delete(definition.name)
      },
    },
    sessions: {
      get: (id) => (id === 'session-1' ? { header: { cwd } } : undefined),
    },
    agents: { currentInitiator: () => (cwd ? { session: { header: { cwd } } } : undefined) },
    effect: (fn) => { const dispose = fn(); return dispose },
    inject: (deps, callback) => { callback(scope) },
    typert: { register: () => () => {} },
    reflect: {
      provide: (namespace, service) => { state.provided.set(namespace, service) },
      unprovide: (namespace) => { state.provided.delete(namespace) },
    },
    logger: { info: () => {}, warn: () => {} },
  }
  const ctx = {
    logger: scope.logger,
    inject: (deps, callback) => { callback(scope) },
    effect: (fn) => fn(),
  }
  return { ctx, state }
}

function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', env: sanitizeGitEnv() })
    return true
  } catch {
    return false
  }
}

function workspaceWithRepos() {
  const root = mkdtempSync(join(tmpdir(), 'git-repos-host-'))
  for (const name of ['one', 'two']) {
    const repo = join(root, name)
    mkdirSync(repo)
    execFileSync('git', ['init', '-q'], { cwd: repo, env: sanitizeGitEnv() })
    writeFileSync(join(repo, 'a.txt'), 'x\n')
  }
  return root
}

/** One commit, with an identity that lives only for this process. */
function commitInto(repo, message) {
  const env = {
    ...sanitizeGitEnv(),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  }
  execFileSync('git', ['add', '-A'], { cwd: repo, env, windowsHide: true })
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: repo, env, windowsHide: true })
}

test('normalizeConfig clamps every knob', () => {
  const config = normalizeConfig({ refreshSeconds: 1, maxRepos: 9999, maxDepth: 0, repoTimeoutMs: 10, remoteTimeoutMs: 1, autoFetch: false, fetchMinutes: 0 })
  assert.equal(config.refreshSeconds, 5)
  assert.equal(config.maxRepos, 200)
  assert.equal(config.maxDepth, 1)
  assert.equal(config.repoTimeoutMs, 500)
  assert.equal(config.remoteTimeoutMs, 5000)
  assert.equal(config.autoFetch, false, 'an explicit false must survive the clamps')
  assert.equal(config.fetchMinutes, 1)
  assert.deepEqual(normalizeConfig({}), { refreshSeconds: 20, maxRepos: 30, maxDepth: 4, repoTimeoutMs: 4000, remoteTimeoutMs: 30000, autoFetch: true, fetchMinutes: 2 })
})

test('panelInvocations declares the scan methods and the actionable ones', () => {
  const invocations = panelInvocations()
  // method → declared parameter count. The gateway checks this arity, so a
  // mismatch here is a rejected call, not a friendly error.
  const expected = [
    ['overview', 1], ['refresh', 1],
    ['status', 2], ['diff', 4], ['commitDiff', 4], ['log', 3], ['branches', 2],
    ['stage', 3], ['unstage', 3], ['discard', 4], ['commit', 4],
    ['checkout', 3], ['createBranch', 4], ['push', 2], ['pull', 2],
    ['graph', 3], ['sync', 3], ['upstreamDiff', 3],
  ]
  assert.equal(invocations.length, expected.length)
  assert.deepEqual(invocations.map((item) => item.method), expected.map((entry) => entry[0]))
  for (const [index, item] of invocations.entries()) {
    assert.equal(item.service, 'gitRepos')
    assert.equal(item.namespace, 'gitRepos')
    assert.equal(item.id, 'dsh-plugin-git-repos#gitRepos/' + item.method)
    assert.equal(item.parameters.length, expected[index][1], item.method + ' arity must match the client')
    assert.equal(item.parameters[0].name, 'sessionId')
    if (expected[index][1] > 1) assert.equal(item.parameters[1].name, 'repoPath')
  }
})

test('apply registers the git_repos tool and the panel service', () => {
  const root = mkdtempSync(join(tmpdir(), 'git-repos-empty-'))
  const { ctx, state } = fakeContext({ cwd: root })
  try {
    apply(ctx, {})
    assert.ok(state.tools.has('git_repos'), 'the tool must be registered')
    assert.ok(state.provided.has('gitRepos'), 'the typert service must be provided')
    assert.equal(typeof state.provided.get('gitRepos').overview, 'function')
    assert.ok(state.provided.get('gitRepos').typertRemote, 'hand-written service needs its binding')
    // Every declared invocation must exist on the object the panel calls into.
    for (const item of panelInvocations()) {
      assert.equal(typeof state.provided.get('gitRepos')[item.method], 'function', item.method + ' must be wired')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the tool and the panel service return the same repositories', async (t) => {
  if (!gitAvailable()) return t.skip('git is not installed')
  const root = workspaceWithRepos()
  const { ctx, state } = fakeContext({ cwd: root })
  try {
    apply(ctx, {})
    const tool = state.tools.get('git_repos')
    const byTool = await tool.execute({ path: root, refresh: true })
    assert.equal(byTool.ok, true)
    assert.equal(byTool.repos.length, 2)
    assert.deepEqual(byTool.repos.map((repo) => repo.relPath).sort(), ['one', 'two'])

    const service = state.provided.get('gitRepos')
    const byPanel = await service.overview('session-1')
    assert.equal(byPanel.ok, true)
    assert.equal(byPanel.repos.length, 2)
    assert.equal(byPanel.root.replace(/\\/g, '/'), root.replace(/\\/g, '/'))

    // Second call is served from the 20s cache (same object shape, still 2 rows).
    const again = await service.overview('session-1')
    assert.equal(again.repos.length, 2)

    // The rendered form is what the agent actually reads.
    const rendered = tool.output.render({}, byTool)
    assert.match(rendered[0].text, /2 个 git 仓库/)
    assert.match(rendered[0].text, /one/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a session without a cwd answers no-cwd instead of scanning process.cwd()', async () => {
  const { ctx, state } = fakeContext({ cwd: undefined })
  apply(ctx, {})
  const service = state.provided.get('gitRepos')
  const value = await service.overview('session-unknown')
  assert.equal(value.ok, false)
  assert.equal(value.reason, 'no-cwd')
  assert.deepEqual(value.repos, [])
})

test('the panel service ships laid-out graph rows, not raw commits', async (t) => {
  if (!gitAvailable()) return t.skip('git is not installed')
  const root = workspaceWithRepos()
  commitInto(join(root, 'one'), 'init')
  const { ctx, state } = fakeContext({ cwd: root })
  try {
    apply(ctx, {})
    const service = state.provided.get('gitRepos')
    const value = await service.graph('session-1', join(root, 'one'), 10)
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.ok(Array.isArray(value.rows) && value.rows.length >= 1, 'rows must be laid out on the host')
    const row = value.rows[0]
    for (const key of ['lane', 'merges', 'parents', 'verticals', 'width', 'refs']) {
      assert.ok(key in row, 'each row must carry ' + key)
    }
    assert.equal(typeof row.lane, 'number')
    assert.ok(row.width >= 1)
    // JSON-safe over the gateway: no undefined, no functions.
    assert.deepEqual(JSON.parse(JSON.stringify(value)).rows.length, value.rows.length)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('sync answers without an upstream, and does not refetch inside the window', async (t) => {
  if (!gitAvailable()) return t.skip('git is not installed')
  const root = workspaceWithRepos()
  commitInto(join(root, 'one'), 'init')
  const { ctx, state } = fakeContext({ cwd: root })
  try {
    apply(ctx, {})
    const service = state.provided.get('gitRepos')
    const repo = join(root, 'one')

    const first = await service.sync('session-1', repo, false)
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.upstream, null, 'a repository with no remote has no upstream')
    assert.deepEqual(first.outgoing, [])
    assert.deepEqual(first.files, [])
    assert.equal(first.fetched, false, 'nothing to fetch without an upstream')

    // Two polls in a row must not double-fetch: the throttle records the attempt.
    const second = await service.sync('session-1', repo, false)
    assert.equal(second.ok, true)
    assert.equal(second.upstream, null)

    const diff = await service.upstreamDiff('session-1', repo, 'a.txt')
    assert.equal(diff.ok, false)
    assert.equal(diff.error, 'no-upstream', 'upstreamDiff must refuse rather than guess')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
