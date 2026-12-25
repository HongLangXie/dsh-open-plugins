/**
 * git-repos — actionable git, host half.
 *
 * `scan.js` answers "what is each repository doing?"; this module answers the
 * next question: "change it".
 *
 * Five rules, all bounded on purpose:
 *   1. Arguments only: every local call goes through `runGit` → `spawn('git',
 *      [args])`; every remote call is shell-quoted by `remote.js`. No raw
 *      user text is ever concatenated into a command.
 *   2. Every path is resolved and proven to stay inside the repository
 *      (`outside-repo`); absolute paths are refused before git sees them
 *      (`bad-path`).
 *   3. Every call carries a timeout and an output cap. A long diff is truncated
 *      and says `truncated: true` instead of freezing the panel.
 *   4. Nothing throws: a failure is a value — `{ ok: false, error, detail }` —
 *      where `detail` is the first line git itself printed.
 *   5. push / pull refuse to guess: no upstream means `no-upstream`, never
 *      "pick origin".
 *
 * Remote workspaces (a local mirror carrying `.remote-ssh.json`) are dispatched
 * to `remote-git.js` after the same path proof; the local body below is the
 * unchanged behaviour for every other path.
 */
import { closeSync, openSync, readSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  failed, failureOf, firstLine, isBinaryDiff, HASH_PATTERN, MAX_DIFF_BYTES,
  MAX_LOG_BYTES, MAX_STATUS_BYTES, MAX_UNTRACKED_BYTES, SMALL_BYTES,
  TIMEOUT_MS, NETWORK_TIMEOUT_MS, clampLimit, classifyDiscardRows, parseBranchRows,
  resolvePath, resolvePaths, safe, untrackedDiffText, untrackedDirText, validBranch,
} from './op-common.js'
import { isConflictCode, parseStatusZ, runGit } from './scan.js'
import { resolveTarget } from './target.js'
import {
  branchesRemote, checkoutRemote, commitDiffRemote, commitRemote, createBranchRemote,
  diffRemote, discardRemote, logRemote, pullRemote, pushRemote, stageRemote,
  statusRemote, unstageRemote,
} from './remote-git.js'

/** Shared option objects: `runGit` only reads them. */
const OPT_SMALL = Object.freeze({ timeoutMs: TIMEOUT_MS, maxBytes: SMALL_BYTES })
const OPT_STATUS = Object.freeze({ timeoutMs: TIMEOUT_MS, maxBytes: MAX_STATUS_BYTES })
const OPT_DIFF = Object.freeze({ timeoutMs: TIMEOUT_MS, maxBytes: MAX_DIFF_BYTES })
const OPT_LOG = Object.freeze({ timeoutMs: TIMEOUT_MS, maxBytes: MAX_LOG_BYTES })
const OPT_PUSH = Object.freeze({ timeoutMs: NETWORK_TIMEOUT_MS, maxBytes: MAX_LOG_BYTES })

/**
 * `resolveTarget` lives in `src/target.js` (shared with `graph.js` / `sync.js`);
 * re-exported here so existing callers and tests keep their import path.
 */
export { resolveTarget }

/** Read at most `limit` bytes from a file, plus whether there is more. */
function readHead(abs, limit) {
  let stats
  try {
    stats = statSync(abs)
  } catch (error) {
    return failed('not-a-file', firstLine(error?.message ?? error))
  }
  if (!stats.isFile()) return failed('not-a-file', abs)
  let fd
  try {
    fd = openSync(abs, 'r')
    const chunk = Buffer.allocUnsafe(limit)
    const read = readSync(fd, chunk, 0, limit, 0)
    return { ok: true, buffer: chunk.subarray(0, read), size: stats.size }
  } catch (error) {
    return failed('read-failed', firstLine(error?.message ?? error))
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* already closed */ }
    }
  }
}

/** Render an untracked file the way a diff would. */
function readUntracked(rel, abs) {
  const head = readHead(abs, MAX_UNTRACKED_BYTES + 1)
  if (!head.ok) return head
  return untrackedDiffText(rel, head.buffer.subarray(0, MAX_UNTRACKED_BYTES), head.size)
}

/** Bounds for a new directory's listing: enough to see it, never unbounded. */
const MAX_DIR_ENTRIES = 500
const MAX_DIR_DEPTH = 6

/**
 * List an untracked directory so a brand-new folder can be inspected from the
 * panel. git reports it as one `?? dir/` record and `head` cannot read it, so
 * without this every new folder answered `not-a-file`.
 */
function readUntrackedDir(rel, abs) {
  let stats
  try {
    stats = statSync(abs)
  } catch (error) {
    return failed('not-a-file', firstLine(error?.message ?? error))
  }
  if (!stats.isDirectory()) return failed('not-a-file', abs)

  const entries = []
  let truncated = false
  const walk = (dir, prefix, depth) => {
    if (truncated) return
    let names
    try {
      names = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    names.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of names) {
      if (entries.length >= MAX_DIR_ENTRIES) { truncated = true; return }
      const child = prefix === '' ? entry.name : prefix + '/' + entry.name
      if (entry.isDirectory()) {
        if (depth >= MAX_DIR_DEPTH) { entries.push(child + '/'); continue }
        walk(join(dir, entry.name), child, depth + 1)
      } else {
        entries.push(child)
      }
    }
  }
  walk(abs, '', 0)
  return untrackedDirText(rel, entries, truncated)
}

/**
 * Branch, divergence, and every changed path split into four buckets.
 * `staged` and `unstaged` are independent on purpose: `MM` is a file that is
 * staged AND still edited, so it appears in both arrays.
 */
const statusOf = safe(async (repo) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return statusRemote(target)
  const root = target.root
  const value = {
    ok: true, branch: null, detached: false, upstream: null, ahead: 0, behind: 0,
    staged: [], unstaged: [], untracked: [], conflicted: [],
  }

  const head = await runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD'], OPT_SMALL)
  if (head.code === 0) {
    value.branch = head.stdout.trim() || null
  } else {
    const short = await runGit(root, ['rev-parse', '--short', 'HEAD'], OPT_SMALL)
    if (short.code === 0) {
      value.branch = short.stdout.trim() || null
      value.detached = true
    }
  }

  const upstream = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], OPT_SMALL)
  if (upstream.code === 0) {
    value.upstream = upstream.stdout.trim() || null
    if (value.upstream) {
      const divergence = await runGit(root, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], OPT_SMALL)
      const match = divergence.code === 0 ? divergence.stdout.trim().match(/^(\d+)\s+(\d+)$/) : null
      if (match) {
        value.behind = Number(match[1])
        value.ahead = Number(match[2])
      }
    }
  }

  const status = await runGit(root, ['status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=normal'], OPT_STATUS)
  if (status.code !== 0) return failureOf(status, 'git status')

  for (const entry of parseStatusZ(status.stdout)) {
    const index = entry.code[0] ?? ' '
    const worktree = entry.code[1] ?? ' '
    const row = { path: entry.path, code: entry.code }
    if (index === '?' && worktree === '?') {
      value.untracked.push(row)
    } else if (isConflictCode(entry.code)) {
      value.conflicted.push(row)
    } else {
      // Both sides are counted: `MM` is staged AND still edited.
      if (index !== ' ' && index !== '?') value.staged.push(row)
      if (worktree !== ' ' && worktree !== '?') value.unstaged.push(row)
    }
  }
  return value
})

/**
 * One file's diff. Untracked files appear in no diff, so they are read from
 * disk and rendered as all-additions.
 */
const diffOf = safe(async (repo, path, staged) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return diffRemote(target, path, staged)
  const checked = resolvePath(target.root, path)
  if (!checked.ok) return checked
  const root = target.root
  const cached = staged === true

  if (!cached) {
    const probe = await runGit(root, ['status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=normal', '--', checked.rel], OPT_SMALL)
    if (probe.code === 0 && parseStatusZ(probe.stdout).some((row) => row.code === '??')) {
      const head = readUntracked(checked.rel, checked.abs)
      if (head.ok) return head
      // A new directory has no bytes to read: list it instead of failing.
      return readUntrackedDir(checked.rel, checked.abs)
    }
  }

  const args = ['diff', '--no-color', '--no-ext-diff', '-U3']
  if (cached) args.push('--cached')
  args.push('--', checked.rel)
  const diff = await runGit(root, args, OPT_DIFF)

  if (diff.error) return failed('git-missing', firstLine(diff.error))
  if (diff.timedOut) return failed('git-timeout', 'git diff timed out')
  // A big diff is truncated, not an error: the panel still shows the top.
  if (diff.overflow) return { ok: true, text: diff.stdout.slice(0, MAX_DIFF_BYTES), truncated: true, binary: false }
  if (diff.code !== 0) return failed('git-failed', firstLine(diff.stderr))
  return { ok: true, text: diff.stdout, truncated: false, binary: isBinaryDiff(diff.stdout) }
})

/** One commit: its file list with per-file line counts, or one file's diff. */
const commitDiffOf = safe(async (repo, hash, path) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return commitDiffRemote(target, hash, path)
  const rev = typeof hash === 'string' ? hash.trim() : ''
  if (!HASH_PATTERN.test(rev)) return failed('bad-hash', String(hash ?? ''))
  const root = target.root

  if (path === null || path === undefined) {
    const numstat = await runGit(root, ['show', '--no-color', '--numstat', '--format=', rev], OPT_LOG)
    if (numstat.code !== 0) return failureOf(numstat, 'git show')
    const stat = await runGit(root, ['show', '--no-color', '--stat', '--format=', rev], OPT_LOG)

    const files = []
    for (const line of numstat.stdout.split('\n')) {
      const row = line.replace(/\r$/, '')
      if (row === '') continue
      const parts = row.split('\t')
      if (parts.length < 3) continue
      files.push({
        path: parts.slice(2).join('\t'),
        add: parts[0] === '-' ? 0 : Number(parts[0]) || 0,
        del: parts[1] === '-' ? 0 : Number(parts[1]) || 0,
      })
    }
    return { ok: true, files, stat: stat.code === 0 ? stat.stdout : '' }
  }

  const checked = resolvePath(root, path)
  if (!checked.ok) return checked
  const show = await runGit(root, ['show', '--no-color', '--format=', rev, '--', checked.rel], OPT_DIFF)
  if (show.error) return failed('git-missing', firstLine(show.error))
  if (show.timedOut) return failed('git-timeout', 'git show timed out')
  if (show.overflow) return { ok: true, text: show.stdout.slice(0, MAX_DIFF_BYTES), truncated: true, binary: false }
  if (show.code !== 0) return failed('git-failed', firstLine(show.stderr))
  return { ok: true, text: show.stdout, truncated: false, binary: isBinaryDiff(show.stdout) }
})

/**
 * Recent commits, newest first. `limit` is clamped to 1..200, default 30.
 * `-z` NUL-separates records because `%b` (the body) contains newlines.
 */
const logOf = safe(async (repo, limit) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return logRemote(target, limit)

  const out = await runGit(
    target.root,
    ['log', '-z', '-n', String(clampLimit(limit)), '--date=short',
      '--pretty=format:%h%x1f%H%x1f%an%x1f%ad%x1f%D%x1f%s%x1f%b'],
    OPT_LOG,
  )
  if (out.code !== 0) {
    // A repository whose first commit has not happened has no log at all:
    // that is an empty list, not a failure to shout about.
    if (/does not have any commits/i.test(out.stderr)) return { ok: true, commits: [], truncated: false }
    return failureOf(out, 'git log')
  }

  const records = out.stdout.split('\0')
  // An overflowed read ends mid-record: drop that tail instead of inventing it.
  if (out.overflow && records.length > 0) records.pop()

  const commits = []
  for (const record of records) {
    const row = record.replace(/^\n/, '').replace(/\r$/, '')
    if (row === '') continue
    const parts = row.split('\x1f')
    commits.push({
      short: parts[0] ?? '',
      hash: parts[1] ?? '',
      author: parts[2] ?? '',
      date: parts[3] ?? '',
      refs: parts[4] ?? '',
      subject: parts[5] ?? '',
      body: (parts.slice(6).join('\x1f') ?? '').replace(/\s+$/, ''),
    })
  }
  return { ok: true, commits, truncated: out.overflow }
})

/** Local branches, which one is checked out, and each one's upstream. */
const branchesOf = safe(async (repo) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return branchesRemote(target)
  const root = target.root

  const head = await runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD'], OPT_SMALL)
  const current = head.code === 0 ? head.stdout.trim() || null : null

  const refs = await runGit(root, ['for-each-ref', '--format=%(refname:short)%1f%(upstream:short)', 'refs/heads'], OPT_LOG)
  if (refs.code !== 0) return failureOf(refs, 'git for-each-ref')
  return { ok: true, current, local: parseBranchRows(refs.stdout, current) }
})

/** `git add -A` for the given repository-relative paths. */
const stagePaths = safe(async (repo, paths) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return stageRemote(target, paths)
  if (!Array.isArray(paths) || paths.length === 0) return failed('bad-path', 'paths must be a non-empty array')
  const checked = resolvePaths(target.root, paths)
  if (!checked.ok) return checked

  const out = await runGit(target.root, ['add', '-A', '--', ...checked.rels], OPT_STATUS)
  if (out.code !== 0) return failureOf(out, 'git add')
  return { ok: true, staged: checked.rels }
})

/** Unstage paths (or everything, when the list is empty) — index only. */
const unstagePaths = safe(async (repo, paths) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return unstageRemote(target, paths)
  const list = Array.isArray(paths) ? paths : []

  const args = ['reset', '-q']
  let rels = []
  if (list.length > 0) {
    const checked = resolvePaths(target.root, list)
    if (!checked.ok) return checked
    rels = checked.rels
    args.push('--', ...rels)
  }

  const out = await runGit(target.root, args, OPT_STATUS)
  if (out.code !== 0) return failureOf(out, 'git reset')
  return { ok: true, unstaged: rels }
})

/**
 * Throw away working-tree edits.
 *
 * Tracked paths are restored from the index (`git checkout --`). A path git
 * does not track has no copy to restore, so "discard" means delete it — that is
 * the only way a newly created file can be thrown away from the panel. A path
 * staged as new (`A`) has no HEAD copy either: it is unstaged first, then
 * deleted. Every path is re-proven to stay inside the repository before it is
 * removed.
 */
const discardPaths = safe(async (repo, paths) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return discardRemote(target, paths)
  if (!Array.isArray(paths) || paths.length === 0) return failed('bad-path', 'paths must be a non-empty array')
  const checked = resolvePaths(target.root, paths)
  if (!checked.ok) return checked
  const root = target.root

  const status = await runGit(root, ['status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=normal', '--', ...checked.rels], OPT_STATUS)
  if (status.code !== 0) return failureOf(status, 'git status')

  const { untracked, added, tracked } = classifyDiscardRows(parseStatusZ(status.stdout))

  const deleted = []
  const remove = (rel) => {
    const proof = resolvePath(root, rel)
    if (!proof.ok) return proof
    try {
      rmSync(proof.abs, { recursive: true, force: true })
    } catch (error) {
      return failed('delete-failed', firstLine(error?.message ?? error))
    }
    deleted.push(rel)
    return null
  }

  if (added.length > 0) {
    const reset = await runGit(root, ['reset', '-q', '--', ...added], OPT_STATUS)
    if (reset.code !== 0) return failureOf(reset, 'git reset')
    for (const rel of added) {
      const bad = remove(rel)
      if (bad) return bad
    }
  }
  for (const rel of untracked) {
    const bad = remove(rel)
    if (bad) return bad
  }
  if (tracked.length > 0) {
    const out = await runGit(root, ['checkout', '--', ...tracked], OPT_STATUS)
    if (out.code !== 0) return failureOf(out, 'git checkout')
  }
  return { ok: true, discarded: tracked, deleted }
})

/**
 * Commit the index. Amend keeps the same `-m` path (no `--no-edit`) so the host
 * always has a message to show.
 */
const commitOf = safe(async (repo, message, amend) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return commitRemote(target, message, amend)
  if (typeof message !== 'string') return failed('empty-message', 'message must be a string')

  let body = message.trim()
  if (body === '') return failed('empty-message', 'commit message is empty')
  if (body.length > 5_000) body = body.slice(0, 5_000)

  const args = ['commit', '-m', body]
  if (amend === true) args.push('--amend')
  const out = await runGit(target.root, args, OPT_STATUS)
  if (out.code !== 0) return failureOf(out, 'git commit')

  const short = await runGit(target.root, ['rev-parse', '--short', 'HEAD'], OPT_SMALL)
  return { ok: true, hash: short.code === 0 ? short.stdout.trim() : '' }
})

/**
 * Switch to an existing branch. `--end-of-options` is the belt to the
 * name-validation braces: even a name git would accept cannot be read as a flag.
 */
const checkoutBranch = safe(async (repo, branch) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return checkoutRemote(target, branch)
  const name = validBranch(branch)
  if (name === null) return failed('bad-branch', String(branch ?? ''))

  const out = await runGit(target.root, ['checkout', '--end-of-options', name], OPT_STATUS)
  if (out.code !== 0) return failureOf(out, 'git checkout')
  return { ok: true, branch: name }
})

/** Create a branch, optionally checking it out in the same step. */
const createBranch = safe(async (repo, name, checkout) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return createBranchRemote(target, name, checkout)
  const branch = validBranch(name)
  if (branch === null) return failed('bad-branch', String(name ?? ''))

  const args = checkout === true ? ['checkout', '-b', branch] : ['branch', branch]
  const out = await runGit(target.root, args, OPT_STATUS)
  if (out.code !== 0) return failureOf(out, 'git checkout -b')
  return { ok: true, branch, created: true, current: checkout === true }
})

/** The configured upstream of HEAD, or null. */
async function upstreamOf(root) {
  const out = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], OPT_SMALL)
  if (out.code !== 0) return null
  return out.stdout.trim() || null
}

/** `git push` to the configured upstream; no upstream is `no-upstream`. */
const pushUpstream = safe(async (repo) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return pushRemote(target)
  const upstream = await upstreamOf(target.root)
  if (upstream === null) return failed('no-upstream', 'HEAD has no upstream branch')

  const out = await runGit(target.root, ['push'], OPT_PUSH)
  if (out.code !== 0) return failureOf(out, 'git push')
  return { ok: true, upstream, detail: firstLine(out.stdout) || firstLine(out.stderr) }
})

/** `git pull --ff-only`: never a merge commit the user did not ask for. */
const pullUpstream = safe(async (repo) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  if (target.remote) return pullRemote(target)
  const upstream = await upstreamOf(target.root)
  if (upstream === null) return failed('no-upstream', 'HEAD has no upstream branch')

  const out = await runGit(target.root, ['pull', '--ff-only'], OPT_PUSH)
  if (out.code !== 0) return failureOf(out, 'git pull')
  return { ok: true, upstream, detail: firstLine(out.stdout) || firstLine(out.stderr) }
})

export {
  branchesOf, checkoutBranch, commitDiffOf, commitOf, createBranch, diffOf,
  discardPaths, logOf, pullUpstream, pushUpstream, stagePaths, statusOf, unstagePaths,
}
