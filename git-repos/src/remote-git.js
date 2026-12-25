/**
 * Remote workspace: the actionable half, over one ssh round trip per panel
 * operation.
 *
 * Every function here answers the SAME shape as its twin in `gitops.js`
 * (`{ ok:true, … }` / `{ ok:false, error, detail }`), because the panel and the
 * host gateway do not care where the repository physically lives. The local
 * half stays untouched: a workspace without `.remote-ssh.json` never reaches
 * this module.
 *
 * Batching rules:
 *   - one `runRemoteBatch` per panel call, several git commands inside it;
 *   - every argument is shell-quoted by `shellQuote`, never concatenated raw;
 *   - paths were already proven repository-relative by `op-common.js`.
 */
import {
  firstLine, failed, failureOf, isBinaryDiff, HASH_PATTERN, MAX_DIFF_BYTES,
  MAX_LOG_BYTES, MAX_STATUS_BYTES, MAX_UNTRACKED_BYTES, clampLimit, classifyDiscardRows,
  parseBranchRows, resolveRemotePath, resolveRemotePaths, untrackedDiffText, untrackedDirText, validBranch,
  REMOTE_TIMEOUT_MS, REMOTE_NETWORK_TIMEOUT_MS,
} from './op-common.js'
import { isConflictCode, parseStatusZ } from './scan.js'
import { parseRepoStatus, repoStatusScript, stripRepoPrefix } from './remote-scan.js'
import { runRemoteBatch, shellQuote, specOf } from './remote.js'

/** `git` with a stable, non-interactive, non-pager environment. */
const GIT = 'git --no-pager -c color.ui=false'

/** Cap for a new directory's listing (mirrors the local half). */
const MAX_DIR_ENTRIES = 500

function contextOf(target) {
  return { info: target.remote.info, remotePath: target.remote.remoteDir }
}

function runBatch(target, specs, timeoutMs = REMOTE_TIMEOUT_MS) {
  return runRemoteBatch(contextOf(target), specs, { timeoutMs })
}

/** Turn a failed batch into the operation failure shape. */
function batchFailure(batch) {
  return failed(batch.error, batch.detail)
}

/** Turn one spec result into the operation failure shape. */
function specFailure(spec, what) {
  if (spec.code === null) return failed('remote-failed', `${what}: no result from the host`)
  return failureOf({ code: spec.code, stderr: spec.stderr, timedOut: false, overflow: spec.truncated }, what)
}

/** Branch, upstream divergence and the four change buckets. */
export async function statusRemote(target) {
  const batch = await runBatch(target, [{ id: 's', cmd: repoStatusScript(shellQuote('.')) }])
  if (!batch.ok) return batchFailure(batch)
  const spec = specOf(batch, 's')
  const parsed = parseRepoStatus(spec.stdout)
  const value = {
    ok: true, branch: parsed.branch, detached: parsed.detached, upstream: parsed.upstream,
    ahead: parsed.ahead, behind: parsed.behind,
    staged: [], unstaged: [], untracked: [], conflicted: [],
  }
  if (parsed.error !== null) return failed(parsed.error)
  if (parsed.status !== null && parsed.status !== '') {
    const buffer = Buffer.from(parsed.status, 'base64')
    for (const entry of parseStatusZ(buffer.toString('utf8'))) {
      const path = stripRepoPrefix(parsed.prefix, entry.path)
      const index = entry.code[0] ?? ' '
      const worktree = entry.code[1] ?? ' '
      const row = { path, code: entry.code }
      if (index === '?' && worktree === '?') value.untracked.push(row)
      else if (isConflictCode(entry.code)) value.conflicted.push(row)
      else {
        if (index !== ' ' && index !== '?') value.staged.push(row)
        if (worktree !== ' ' && worktree !== '?') value.unstaged.push(row)
      }
    }
  }
  return value
}

/** One file's diff; untracked files are rendered from their remote bytes. */
export async function diffRemote(target, path, staged) {
  const checked = resolveRemotePath(path)
  if (!checked.ok) return checked
  const rel = shellQuote(checked.rel)
  const cached = staged === true
  const diffArgs = `${GIT} diff --relative --no-color --no-ext-diff -U3${cached ? ' --cached' : ''} -- ${rel}`
  const batch = await runBatch(target, [
    { id: 'st', cmd: `${GIT} status --porcelain=v1 --no-renames -z --untracked-files=normal -- ${rel}` },
    { id: 'df', cmd: diffArgs, maxBytes: MAX_DIFF_BYTES },
    { id: 'fh', cmd: `head -c ${MAX_UNTRACKED_BYTES + 1} < ${rel}`, maxBytes: MAX_UNTRACKED_BYTES + 1 },
    { id: 'fs', cmd: `wc -c < ${rel}` },
    { id: 'fl', cmd: `find ${rel} -maxdepth 6 -type f 2>/dev/null | head -n ${MAX_DIR_ENTRIES}` },
  ])
  if (!batch.ok) return batchFailure(batch)

  const status = specOf(batch, 'st')
  const untracked = status.code === 0 && parseStatusZ(status.stdout).some((row) => row.code === '??')
  if (!cached && untracked) {
    const head = specOf(batch, 'fh')
    if (head.code === null || head.code !== 0) {
      // A new directory has no bytes to read: list it instead of failing.
      const list = specOf(batch, 'fl')
      const entries = list.code === 0
        ? String(list.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        : []
      if (entries.length > 0) return untrackedDirText(checked.rel, entries, entries.length >= MAX_DIR_ENTRIES)
      return failed('not-a-file', head.stderr.trim() || checked.rel)
    }
    const size = Number(specOf(batch, 'fs').stdout.trim()) || head.buffer.length
    return untrackedDiffText(checked.rel, head.buffer.subarray(0, MAX_UNTRACKED_BYTES), size)
  }

  const spec = specOf(batch, 'df')
  if (spec.code !== 0) return specFailure(spec, 'git diff')
  if (spec.truncated) return { ok: true, text: spec.stdout.slice(0, MAX_DIFF_BYTES), truncated: true, binary: false }
  return { ok: true, text: spec.stdout, truncated: false, binary: isBinaryDiff(spec.stdout) }
}

/** One commit: its file list with line counts, or one file's diff. */
export async function commitDiffRemote(target, hash, path) {
  const rev = typeof hash === 'string' ? hash.trim() : ''
  if (!HASH_PATTERN.test(rev)) return failed('bad-hash', String(hash ?? ''))
  const revArg = shellQuote(rev)

  if (path === null || path === undefined) {
    const batch = await runBatch(target, [
      { id: 'ns', cmd: `${GIT} show --relative --no-color --numstat --format= ${revArg}`, maxBytes: MAX_LOG_BYTES },
      { id: 'st', cmd: `${GIT} show --relative --no-color --stat --format= ${revArg}`, maxBytes: MAX_LOG_BYTES },
    ])
    if (!batch.ok) return batchFailure(batch)
    const numstat = specOf(batch, 'ns')
    if (numstat.code !== 0) return specFailure(numstat, 'git show')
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
    const stat = specOf(batch, 'st')
    return { ok: true, files, stat: stat.code === 0 ? stat.stdout : '' }
  }

  const checked = resolveRemotePath(path)
  if (!checked.ok) return checked
  const batch = await runBatch(target, [{ id: 'sh', cmd: `${GIT} show --relative --no-color --format= ${revArg} -- ${shellQuote(checked.rel)}`, maxBytes: MAX_DIFF_BYTES }])
  if (!batch.ok) return batchFailure(batch)
  const spec = specOf(batch, 'sh')
  if (spec.code !== 0) return specFailure(spec, 'git show')
  if (spec.truncated) return { ok: true, text: spec.stdout.slice(0, MAX_DIFF_BYTES), truncated: true, binary: false }
  return { ok: true, text: spec.stdout, truncated: false, binary: isBinaryDiff(spec.stdout) }
}

/** Recent commits, newest first (`-z` keeps multi-line bodies separable). */
export async function logRemote(target, limit) {
  const count = clampLimit(limit)
  const pretty = shellQuote('%h%x1f%H%x1f%an%x1f%ad%x1f%D%x1f%s%x1f%b')
  const batch = await runBatch(target, [{
    id: 'lg',
    cmd: `${GIT} log -z -n ${count} --date=short --pretty=format:${pretty}`,
    maxBytes: MAX_LOG_BYTES,
  }])
  if (!batch.ok) return batchFailure(batch)
  const spec = specOf(batch, 'lg')
  if (spec.code !== 0) {
    if (/does not have any commits/i.test(spec.stderr)) return { ok: true, commits: [], truncated: false }
    return specFailure(spec, 'git log')
  }
  const records = spec.stdout.split('\0')
  if (spec.truncated && records.length > 0) records.pop()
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
  return { ok: true, commits, truncated: spec.truncated }
}

/** Local branches, which one is checked out, and each one's upstream. */
export async function branchesRemote(target) {
  // `%(…)` is a shell metacharacter pair: unquoted it kills the whole batch.
  const format = shellQuote('%(refname:short)%1f%(upstream:short)')
  const batch = await runBatch(target, [
    { id: 'hd', cmd: `${GIT} symbolic-ref --short -q HEAD` },
    { id: 'rf', cmd: `${GIT} for-each-ref --format=${format} refs/heads`, maxBytes: MAX_LOG_BYTES },
  ])
  if (!batch.ok) return batchFailure(batch)
  const head = specOf(batch, 'hd')
  const current = head.code === 0 ? head.stdout.trim() || null : null
  const refs = specOf(batch, 'rf')
  if (refs.code !== 0) return specFailure(refs, 'git for-each-ref')
  return { ok: true, current, local: parseBranchRows(refs.stdout, current) }
}

/** Stage the given repository-relative paths. */
export async function stageRemote(target, paths) {
  if (!Array.isArray(paths) || paths.length === 0) return failed('bad-path', 'paths must be a non-empty array')
  const checked = resolveRemotePaths(paths)
  if (!checked.ok) return checked
  const batch = await runBatch(target, [{
    id: 'add',
    cmd: `${GIT} add -A -- ${checked.rels.map(shellQuote).join(' ')}`,
    maxBytes: MAX_STATUS_BYTES,
  }])
  if (!batch.ok) return batchFailure(batch)
  const spec = specOf(batch, 'add')
  if (spec.code !== 0) return specFailure(spec, 'git add')
  return { ok: true, staged: checked.rels }
}

/** Unstage paths (or everything, when the list is empty) — index only. */
export async function unstageRemote(target, paths) {
  const list = Array.isArray(paths) ? paths : []
  let rels = []
  if (list.length > 0) {
    const checked = resolveRemotePaths(list)
    if (!checked.ok) return checked
    rels = checked.rels
  }
  const args = rels.length > 0 ? ` -- ${rels.map(shellQuote).join(' ')}` : ''
  const batch = await runBatch(target, [{ id: 'rst', cmd: `${GIT} reset -q${args}`, maxBytes: MAX_STATUS_BYTES }])
  if (!batch.ok) return batchFailure(batch)
  const spec = specOf(batch, 'rst')
  if (spec.code !== 0) return specFailure(spec, 'git reset')
  return { ok: true, unstaged: rels }
}

/**
 * Discard working-tree edits, including newly created files.
 *
 * Tracked paths are restored with `git checkout --`. A path git does not track
 * has no copy to restore, so "discard" means delete it (`rm -rf`); a path staged
 * as new (`A`) is unstaged first and then deleted. The classification happens
 * here, not in the shell, so the destructive command only ever receives paths
 * git itself reported as untracked / newly added.
 *
 * Two round trips on purpose: the second one is built from the first one's
 * answer, and `reset && rm` keeps "unstage then delete" atomic per group.
 */
export async function discardRemote(target, paths) {
  if (!Array.isArray(paths) || paths.length === 0) return failed('bad-path', 'paths must be a non-empty array')
  const checked = resolveRemotePaths(paths)
  if (!checked.ok) return checked
  const list = checked.rels.map(shellQuote).join(' ')

  const probe = await runBatch(target, [
    { id: 'st', cmd: `${GIT} status --porcelain=v1 --no-renames -z --untracked-files=normal -- ${list}`, maxBytes: MAX_STATUS_BYTES },
    { id: 'pf', cmd: `${GIT} rev-parse --show-prefix` },
  ])
  if (!probe.ok) return batchFailure(probe)
  const status = specOf(probe, 'st')
  if (status.code !== 0) return specFailure(status, 'git status')
  const prefix = specOf(probe, 'pf').stdout.trim()

  const rows = parseStatusZ(status.stdout).map((row) => ({ code: row.code, path: stripRepoPrefix(prefix, row.path) }))
  const { untracked, added, tracked } = classifyDiscardRows(rows)

  const specs = []
  if (added.length > 0) {
    const q = added.map(shellQuote).join(' ')
    specs.push({ id: 'ad', cmd: `${GIT} reset -q -- ${q} && rm -rf -- ${q}`, maxBytes: MAX_STATUS_BYTES })
  }
  if (untracked.length > 0) {
    specs.push({ id: 'rm', cmd: `rm -rf -- ${untracked.map(shellQuote).join(' ')}`, maxBytes: MAX_STATUS_BYTES })
  }
  if (tracked.length > 0) {
    specs.push({ id: 'co', cmd: `${GIT} checkout -- ${tracked.map(shellQuote).join(' ')}`, maxBytes: MAX_STATUS_BYTES })
  }
  if (specs.length === 0) return { ok: true, discarded: [], deleted: [] }

  const batch = await runBatch(target, specs)
  if (!batch.ok) return batchFailure(batch)
  for (const item of specs) {
    const out = specOf(batch, item.id)
    if (out.code !== 0) return specFailure(out, item.id === 'co' ? 'git checkout' : 'rm')
  }
  return { ok: true, discarded: tracked, deleted: untracked.concat(added) }
}

/** Commit the index; amend keeps the caller's message. */
export async function commitRemote(target, message, amend) {
  if (typeof message !== 'string') return failed('empty-message', 'message must be a string')
  const body = message.trim()
  if (body === '') return failed('empty-message', 'commit message is empty')
  const args = [`commit`, '-m', shellQuote(body.slice(0, 5_000))]
  if (amend === true) args.push('--amend')
  const batch = await runBatch(target, [
    { id: 'cm', cmd: `${GIT} ${args.join(' ')}`, maxBytes: MAX_STATUS_BYTES },
    { id: 'hx', cmd: `${GIT} rev-parse --short HEAD` },
  ])
  if (!batch.ok) return batchFailure(batch)
  const spec = specOf(batch, 'cm')
  if (spec.code !== 0) return specFailure(spec, 'git commit')
  const hash = specOf(batch, 'hx')
  return { ok: true, hash: hash.code === 0 ? hash.stdout.trim() : '' }
}

/** Switch to an existing branch. */
export async function checkoutRemote(target, branch) {
  const name = validBranch(branch)
  if (name === null) return failed('bad-branch', String(branch ?? ''))
  // No `--end-of-options` here: remote hosts can run git older than the version
  // that taught `checkout` that flag (2.34 rejects it as a pathspec). The name
  // whitelist in `validBranch` already refuses anything option-shaped, so this
  // argument cannot be read as a flag.
  const batch = await runBatch(target, [{ id: 'co', cmd: `${GIT} checkout ${shellQuote(name)}`, maxBytes: MAX_STATUS_BYTES }])
  if (!batch.ok) return batchFailure(batch)
  const spec = specOf(batch, 'co')
  if (spec.code !== 0) return specFailure(spec, 'git checkout')
  return { ok: true, branch: name }
}

/** Create a branch, optionally checking it out in the same step. */
export async function createBranchRemote(target, name, checkout) {
  const branch = validBranch(name)
  if (branch === null) return failed('bad-branch', String(name ?? ''))
  const cmd = checkout === true
    ? `${GIT} checkout -b ${shellQuote(branch)}`
    : `${GIT} branch ${shellQuote(branch)}`
  const batch = await runBatch(target, [{ id: 'cb', cmd, maxBytes: MAX_STATUS_BYTES }])
  if (!batch.ok) return batchFailure(batch)
  const spec = specOf(batch, 'cb')
  if (spec.code !== 0) return specFailure(spec, 'git checkout -b')
  return { ok: true, branch, created: true, current: checkout === true }
}

/**
 * push / pull: the upstream check runs on the host inside the same round trip,
 * so "no upstream" is still a clean `no-upstream` value rather than a guess.
 * @param {object} target
 * @param {'push'|'pull'} kind
 */
async function networkRemote(target, kind) {
  const verb = kind === 'push' ? 'push' : 'pull --ff-only'
  const script = [
    `DSH_UP=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null) || DSH_UP=''`,
    'if [ -z "$DSH_UP" ]; then',
    `  printf '@@NOUP@@1\\n'`,
    '  exit 0',
    'fi',
    `printf '@@UP@@%s\\n' "$DSH_UP"`,
    `git ${verb} >"$DSH_TMP/no" 2>"$DSH_TMP/ne"`,
    `printf '@@RC@@%s\\n' "$?"`,
    `printf '@@OUT@@%s\\n' "$(head -n 1 "$DSH_TMP/no" | tr -d '\\r')"`,
    `printf '@@ERR@@%s\\n' "$(head -n 2 "$DSH_TMP/ne" | tr '\\r\\n' '  ')"`,
  ].join('\n')
  const batch = await runBatch(target, [{ id: 'net', cmd: script, maxBytes: MAX_LOG_BYTES }], REMOTE_NETWORK_TIMEOUT_MS)
  if (!batch.ok) return batchFailure(batch)
  const spec = specOf(batch, 'net')
  const parsed = parseNetwork(spec.stdout)
  if (parsed.noUpstream) return failed('no-upstream', 'HEAD has no upstream branch')
  if (parsed.code !== 0) return failed('git-failed', firstLine(parsed.error) || firstLine(parsed.out) || `git ${kind}`)
  return { ok: true, upstream: parsed.upstream, detail: firstLine(parsed.out) || firstLine(parsed.error) }
}

function parseNetwork(stdout) {
  const value = { noUpstream: false, upstream: null, code: null, out: '', error: '' }
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (line.startsWith('@@NOUP@@')) { value.noUpstream = true; continue }
    if (line.startsWith('@@UP@@')) { value.upstream = line.slice(6).trim() || null; continue }
    if (line.startsWith('@@RC@@')) { value.code = Number(line.slice(6).trim()); continue }
    if (line.startsWith('@@OUT@@')) { value.out = line.slice(7).trim(); continue }
    if (line.startsWith('@@ERR@@')) { value.error = line.slice(7).trim(); continue }
  }
  return value
}

export const pushRemote = (target) => networkRemote(target, 'push')
export const pullRemote = (target) => networkRemote(target, 'pull')
