/**
 * Remote workspace scan: the same answer `scan.js` gives locally, asked over
 * SSH instead of on this machine.
 *
 * Two round trips, not N:
 *   1. discovery — is the workspace itself inside a repository, and where are
 *      the nested `.git` entries (bounded depth, pruned junk directories);
 *   2. one batch — branch / divergence / status for every repository found.
 *
 * The rows use the LOCAL mirror spelling (`<mirror>/app`) because that is the
 * path the panel hands back to the host for every later operation; translating
 * it to the remote path happens once, in `gitops.js`.
 *
 * A workspace may sit INSIDE a repository (`~/yandex/ats3089x/sdk` is a
 * subdirectory of the `ats3089x` checkout). The local scanner cannot see that
 * — there is no `.git` below the workspace root — so the remote scanner asks
 * git for the enclosing work tree and reports the workspace root as the repo.
 * `git -C <root>` then behaves like the subdirectory view the user expects.
 */
import { basename, join } from 'node:path'

import { isConflictCode, parseAheadBehind, parseStatusZ } from './scan.js'
import { MAX_STATUS_BYTES } from './op-common.js'
import { execRemote, runRemoteBatch, shellQuote } from './remote.js'

/** Directory names never worth descending into; mirrors `scan.js` SKIP_DIRS. */
const SKIP_DIRS = [
  'node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'coverage',
  '__pycache__', '.venv', 'venv', 'tmp', 'temp', 'cache',
]
const MAX_FIND_LINES = 400

/**
 * Script for one repository: branch, upstream divergence and `status -z`.
 * Requires the batch's `$DSH_TMP` scratch directory (always present there).
 * @param {string} dirRef already shell-quoted directory, relative to the repo batch cwd
 */
export function repoStatusScript(dirRef) {
  return [
    `DSH_D=${dirRef}`,
    `DSH_B=$(git -C "$DSH_D" symbolic-ref --short -q HEAD 2>/dev/null) || DSH_B=''`,
    'DSH_DET=0',
    'if [ -z "$DSH_B" ]; then',
    '  DSH_B=$(git -C "$DSH_D" rev-parse --short HEAD 2>/dev/null)',
    '  if [ -n "$DSH_B" ]; then DSH_DET=1; fi',
    'fi',
    `printf '@@B@@%s\\n' "$DSH_B"`,
    `printf '@@D@@%s\\n' "$DSH_DET"`,
    // Porcelain paths are ALWAYS repository-root relative (git ignores
    // status.relativePaths there). When the workspace is a subdirectory of a
    // repository, that prefix has to be stripped before the path can be handed
    // back to `git add -- <path>` (which is cwd-relative). `@@P@@` carries it.
    `printf '@@P@@%s\\n' "$(git -C "$DSH_D" rev-parse --show-prefix 2>/dev/null)"`,
    `DSH_UP=$(git -C "$DSH_D" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null) || DSH_UP=''`,
    `printf '@@U@@%s\\n' "$DSH_UP"`,
    'if [ -n "$DSH_UP" ]; then',
    `  printf '@@AB@@%s\\n' "$(git -C "$DSH_D" rev-list --left-right --count '@{u}...HEAD' 2>/dev/null)"`,
    'fi',
    `if git -C "$DSH_D" status --porcelain=v1 --no-renames -z --untracked-files=normal >"$DSH_TMP/st" 2>"$DSH_TMP/se"; then`,
    `  DSH_SZ=$(wc -c <"$DSH_TMP/st" 2>/dev/null | tr -d ' ')`,
    '  case "$DSH_SZ" in',
    `    ''|*[!0-9]*) DSH_SZ=0 ;;`,
    '  esac',
    `  if [ "$DSH_SZ" -gt ${MAX_STATUS_BYTES} ]; then`,
    `    printf '@@SE@@git-status-too-large\\n'`,
    '  else',
    `    printf '@@S@@%s\\n' "$DSH_SZ"`,
    `    base64 <"$DSH_TMP/st" | tr -d '\\n'`,
    `    printf '\\n'`,
    '  fi',
    'else',
    `  printf '@@SE@@%s\\n' "$(head -n 1 "$DSH_TMP/se" | tr -d '\\r')"`,
    'fi',
  ].join('\n')
}

/**
 * Parse what `repoStatusScript` printed.
 * @param {string} stdout
 */
export function parseRepoStatus(stdout) {
  const value = { branch: null, detached: false, upstream: null, ahead: 0, behind: 0, prefix: '', status: null, statusBytes: 0, error: null }
  const lines = String(stdout ?? '').split(/\r?\n/)
  let waitingStatus = false
  for (const line of lines) {
    if (waitingStatus) {
      waitingStatus = false
      value.status = line
      continue
    }
    if (line.startsWith('@@B@@')) { value.branch = line.slice(5).trim() || null; continue }
    if (line.startsWith('@@D@@')) { value.detached = line.slice(5).trim() === '1'; continue }
    if (line.startsWith('@@P@@')) { value.prefix = line.slice(5).trim(); continue }
    if (line.startsWith('@@U@@')) { value.upstream = line.slice(5).trim() || null; continue }
    if (line.startsWith('@@AB@@')) {
      const parsed = parseAheadBehind(line.slice(6))
      if (parsed) { value.behind = parsed.behind; value.ahead = parsed.ahead }
      continue
    }
    if (line.startsWith('@@S@@')) { value.statusBytes = Number(line.slice(5).trim()) || 0; waitingStatus = true; continue }
    if (line.startsWith('@@SE@@')) { value.error = line.slice(6).trim() || 'git-status-failed'; continue }
  }
  if (!value.branch && !value.detached && value.status === null && value.error === null) {
    value.error = 'git-failed'
  }
  return value
}

/** Build the discovery script (one round trip: toplevel + `.git` list). */
export function discoveryScript(remotePath, maxDepth = 4) {
  const pruneNames = SKIP_DIRS.map((name) => `-name ${shellQuote(name)}`).join(' -o ')
  const lines = [
    'set +e',
    'export LC_ALL=C',
    `DSH_ROOT=${shellQuote(remotePath)}`,
    'case "$DSH_ROOT" in',
    `  '~') DSH_ROOT="$HOME" ;;`,
    `  '~/'*) DSH_ROOT="$HOME/\${DSH_ROOT#'~/'}" ;;`,
    'esac',
    `if [ ! -d "$DSH_ROOT" ]; then printf '%s\\n' '@@DSH-NODIR@@'; exit 0; fi`,
    `if ! cd "$DSH_ROOT" 2>/dev/null; then printf '%s\\n' '@@DSH-NODIR@@'; exit 0; fi`,
    `if ! command -v git >/dev/null 2>&1; then printf '%s\\n' '@@DSH-NOGIT@@'; exit 0; fi`,
    `printf '@@DSH-PWD@@%s\\n' "$(pwd -P 2>/dev/null || pwd)"`,
    `printf '@@DSH-TOP@@%s\\n' "$(git -C . rev-parse --show-toplevel 2>/dev/null)"`,
    'find .',
    `  -maxdepth ${Math.max(1, Math.floor(maxDepth) + 1)}`,
    `  \\( -name '.*' ! -name '.git' -prune \\) -o`,
    `  \\( -type d \\( ${pruneNames} \\) -prune \\) -o`,
    `  \\( -name .git -prune -print \\) 2>/dev/null`,
    `  | sed 's|^\\./||' | head -n ${MAX_FIND_LINES}`,
  ]
  return `${lines.join('\n')}\n`
}

/**
 * Parse discovery output: the workspace root, its enclosing work tree (when
 * any) and every `.git` entry found below the root.
 * @param {string} stdout
 */
export function parseDiscovery(stdout) {
  const value = { pwd: '', top: '', gitDirs: [], noGit: false, noDir: false, truncated: false }
  const lines = String(stdout ?? '').split(/\r?\n/)
  for (const line of lines) {
    if (line === '@@DSH-NOGIT@@') { value.noGit = true; continue }
    if (line === '@@DSH-NODIR@@') { value.noDir = true; continue }
    if (line.startsWith('@@DSH-PWD@@')) { value.pwd = line.slice(11).trim(); continue }
    if (line.startsWith('@@DSH-TOP@@')) { value.top = line.slice(11).trim(); continue }
    if (line.startsWith('@@')) continue
    const trimmed = line.trim()
    if (trimmed === '' || !trimmed.endsWith('.git')) continue
    const dir = trimmed.slice(0, -'.git'.length).replace(/\/+$/, '')
    if (dir === '' || dir === '.') continue
    value.gitDirs.push(dir)
  }
  value.truncated = value.gitDirs.length >= MAX_FIND_LINES
  return value
}

/**
 * Strip the repository-root prefix from a porcelain path. A no-op when the
 * workspace IS the repository root (prefix `''`) or when git already printed a
 * cwd-relative path.
 */
export function stripRepoPrefix(prefix, path) {
  const head = String(prefix ?? '')
  const value = String(path ?? '')
  if (head === '' || value === '') return value
  return value.startsWith(head) ? value.slice(head.length) : value
}

/** Normalise a remote absolute path for comparison (trailing slashes, `~`). */
function normalizeRemotePath(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
}

/** True when `child` is `parent` or lives under it. */
function isUnder(parent, child) {
  const p = normalizeRemotePath(parent)
  const c = normalizeRemotePath(child)
  if (p === '' || c === '') return false
  return c === p || c.startsWith(`${p}/`)
}

/**
 * Drop repositories that live inside another repository (submodules, vendored
 * checkouts) and cap the list. Deeper paths are considered last.
 * @param {string[]} rels POSIX paths relative to the workspace root
 * @param {number} maxRepos
 */
export function pruneNestedRepos(rels, maxRepos) {
  const unique = [...new Set(rels)]
  unique.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
  const kept = []
  for (const rel of unique) {
    if (kept.some((parent) => parent === '' ? true : rel === parent || rel.startsWith(`${parent}/`))) continue
    kept.push(rel)
    if (kept.length >= maxRepos) break
  }
  return kept
}

function emptyTotals() {
  return { repos: 0, changed: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, ahead: 0, behind: 0, failing: 0 }
}

/**
 * Scan a remote workspace and return the exact shape `scanWorkspace` returns.
 * @param {string} localRoot local mirror path (what the panel shows and calls back with)
 * @param {{ info:object, mirrorRoot:string, remotePath:string }} context
 * @param {{ maxDepth?:number, maxRepos?:number, repoTimeoutMs?:number, maxBytes?:number }} [options]
 */
export async function scanRemoteWorkspace(localRoot, context, options = {}) {
  const startedAt = Date.now()
  const maxDepth = options.maxDepth ?? 4
  const maxRepos = options.maxRepos ?? 30
  const timeoutMs = options.repoTimeoutMs ?? 30_000
  const base = {
    root: localRoot,
    reason: null,
    detail: null,
    repos: [],
    totals: emptyTotals(),
    truncated: false,
    scannedDirs: 0,
    elapsedMs: 0,
    at: new Date().toISOString(),
    remote: { host: context.info?.host ?? '', user: context.info?.user ?? '', remotePath: context.remotePath },
  }

  const discovery = await execRemote(context.info, discoveryScript(context.remotePath, maxDepth), { timeoutMs })
  if (discovery.error) {
    return { ...base, ok: false, reason: 'remote-ssh', detail: discovery.error, elapsedMs: Date.now() - startedAt }
  }
  const found = parseDiscovery(discovery.stdout)
  if (found.noDir) {
    return { ...base, ok: false, reason: 'remote-dir-missing', detail: context.remotePath, elapsedMs: Date.now() - startedAt }
  }
  if (found.noGit) {
    return { ...base, ok: false, reason: 'remote-no-git', detail: '远端没有 git', elapsedMs: Date.now() - startedAt }
  }
  if (discovery.timedOut) {
    return { ...base, ok: false, reason: 'remote-timeout', detail: '远端扫描超时', elapsedMs: Date.now() - startedAt }
  }

  const rootIsRepo = found.top !== '' && normalizeRemotePath(found.top) === normalizeRemotePath(found.pwd)
  const rootInsideRepo = found.top !== '' && !rootIsRepo && isUnder(found.top, found.pwd)
  const discovered = pruneNestedRepos(found.gitDirs.filter((rel) => rel !== ''), maxRepos)
  const rels = rootIsRepo
    ? ['']
    : [...(rootInsideRepo ? [''] : []), ...discovered].slice(0, maxRepos)
  const truncated = found.truncated || (rootIsRepo ? false : discovered.length + (rootInsideRepo ? 1 : 0) > rels.length)

  if (rels.length === 0) {
    return { ...base, ok: true, truncated, scannedDirs: found.gitDirs.length, elapsedMs: Date.now() - startedAt }
  }

  const specs = rels.map((rel, index) => ({
    id: `r${index}`,
    cmd: repoStatusScript(shellQuote(rel === '' ? '.' : `./${rel}`)),
  }))
  const batch = await runRemoteBatch(context, specs, { timeoutMs: timeoutMs + 15_000 })
  const reals = found.gitDirs.length
  if (!batch.ok) {
    const rows = rels.map((rel) => failedRow(localRoot, context, rel, rootInsideRepo, found.top, batch.error))
    return { ...base, ok: false, reason: batch.error, detail: batch.detail, repos: rows, totals: totalsOf(rows), truncated, scannedDirs: reals, elapsedMs: Date.now() - startedAt }
  }

  const results = batch.results
  const rows = rels.map((rel, index) => {
    const spec = results[`r${index}`] ?? { stdout: '', code: null, stderr: '' }
    return rowFrom(context, localRoot, rel, rootInsideRepo, found.top, spec)
  })
  return {
    ...base,
    ok: true,
    repos: rows,
    totals: totalsOf(rows),
    truncated,
    scannedDirs: reals,
    elapsedMs: Date.now() - startedAt,
  }
}

/** Historical name kept for readability at the call sites below. */
function totalsOf(repos) {
  const totals = emptyTotals()
  for (const repo of repos) {
    totals.staged += repo.staged
    totals.unstaged += repo.unstaged
    totals.untracked += repo.untracked
    totals.conflicted += repo.conflicted
    totals.changed += repo.changed
    if (repo.ahead > 0) totals.ahead += 1
    if (repo.behind > 0) totals.behind += 1
  }
  totals.repos = repos.length
  totals.failing = repos.filter((repo) => repo.error !== null).length
  return totals
}

function rowBase(context, localRoot, rel) {
  const localPath = rel === '' ? localRoot : join(localRoot, ...rel.split('/'))
  const name = rel === ''
    ? basename(normalizeRemotePath(context.remotePath)) || localPath
    : basename(rel)
  return {
    path: localPath,
    name,
    relPath: rel === '' ? '.' : rel,
    branch: null,
    detached: false,
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    changed: 0,
    files: [],
    filesTruncated: false,
    error: null,
    remote: true,
    insideRepo: false,
  }
}

function failedRow(localRoot, context, rel, rootInsideRepo, top, error) {
  const row = rowBase(context, localRoot, rel)
  row.error = String(error ?? 'remote-failed')
  row.insideRepo = rel === '' && rootInsideRepo
  if (row.insideRepo) row.partOf = basename(normalizeRemotePath(top))
  return row
}

function rowFrom(context, localRoot, rel, rootInsideRepo, top, spec) {
  const row = rowBase(context, localRoot, rel)
  if (rel === '' && rootInsideRepo) {
    row.insideRepo = true
    row.partOf = basename(normalizeRemotePath(top))
    row.name = row.partOf || row.name
  }
  if (spec.code === null) {
    row.error = 'remote-failed'
    return row
  }
  const parsed = parseRepoStatus(spec.stdout)
  row.branch = parsed.branch
  row.detached = parsed.detached
  row.ahead = parsed.ahead
  row.behind = parsed.behind
  if (parsed.status !== null && parsed.status !== '') {
    const buffer = Buffer.from(parsed.status, 'base64')
    for (const entry of parseStatusZ(buffer.toString('utf8'))) {
      const path = stripRepoPrefix(parsed.prefix, entry.path)
      const index = entry.code[0] ?? ' '
      const worktree = entry.code[1] ?? ' '
      if (index === '?' && worktree === '?') row.untracked += 1
      else if (isConflictCode(entry.code)) row.conflicted += 1
      else {
        if (index !== ' ' && index !== '?') row.staged += 1
        if (worktree !== ' ' && worktree !== '?') row.unstaged += 1
      }
      row.changed += 1
      if (row.files.length < 6) row.files.push(path)
      else row.filesTruncated = true
    }
  }
  if (parsed.error !== null) row.error = parsed.error
  return row
}
