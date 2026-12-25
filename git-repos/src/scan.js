/**
 * Workspace scan: find every git repository under one directory and read its
 * branch plus working-tree counts.
 *
 * Why this exists: the host's own git integration (`dsh-workspace-changes`) and
 * every third-party panel we tried only answer for the ONE repository that
 * contains the session cwd. A workspace shaped like
 * `D:\work\` (containing `proj-a/`, `proj-b/`, ...) therefore shows nothing at
 * all, even though there are three repositories inside it.
 *
 * Three rules, all bounded on purpose:
 *   1. Discovery never descends into a repository it already found (nested
 *      repositories are almost always submodules or vendored checkouts).
 *   2. Every git call has its own timeout and an output cap.
 *   3. `scanWorkspace` has a total budget; whatever is left over is reported as
 *      `budget` instead of silently missing.
 */
import { spawn } from 'node:child_process'
import { readdirSync, existsSync, statSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'

// 宿主可能注入"半套" GIT_CONFIG_*（有 COUNT/VALUE、没有 KEY），那会让任何 git 命令直接失败；
// 起子进程前先净化，真实运行与测试走同一条净化逻辑。
import { sanitizeGitEnv } from './git-env.js'

/** Directory names never worth descending into. Lower-case compare. */
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'coverage',
  '__pycache__', '.venv', 'venv', 'tmp', 'temp', 'cache',
])

/** How many changed paths one repository reports to the UI. */
const FILE_SAMPLE = 6

export const DEFAULTS = Object.freeze({
  maxDepth: 4,
  maxDirs: 4000,
  maxRepos: 30,
  repoTimeoutMs: 4000,
  totalBudgetMs: 12000,
  maxStatusBytes: 4 * 1024 * 1024,
})

/**
 * True when `dir` holds a `.git` entry (directory, worktree file, or symlink).
 * A worktree checkout has a `.git` FILE, so `existsSync` is the right probe.
 * @param {string} dir
 * @returns {boolean}
 */
export function hasGitEntry(dir) {
  try {
    return existsSync(join(dir, '.git'))
  } catch {
    return false
  }
}

/**
 * Breadth-first walk for repositories.
 * @param {string} root absolute directory to scan
 * @param {{ maxDepth?: number, maxDirs?: number, maxRepos?: number }} [options]
 * @returns {{ repos: string[], truncated: boolean, visited: number }}
 */
export function discoverRepos(root, options = {}) {
  const maxDepth = options.maxDepth ?? DEFAULTS.maxDepth
  const maxDirs = options.maxDirs ?? DEFAULTS.maxDirs
  const maxRepos = options.maxRepos ?? DEFAULTS.maxRepos
  const repos = []
  let visited = 0
  let truncated = false
  const queue = [{ dir: root, depth: 0 }]

  while (queue.length > 0) {
    const current = queue.shift()
    if (visited >= maxDirs) {
      truncated = true
      break
    }
    visited += 1

    if (hasGitEntry(current.dir)) {
      repos.push(current.dir)
      if (repos.length >= maxRepos) {
        truncated = true
        break
      }
      // A repository is one answer: do not descend into it.
      continue
    }
    if (current.depth >= maxDepth) {
      truncated = true
      continue
    }

    let entries
    try {
      entries = readdirSync(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue // symlinks are skipped: no loops
      if (entry.name === '.git' || entry.name.startsWith('.')) continue
      if (SKIP_DIRS.has(entry.name.toLowerCase())) continue
      queue.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 })
    }
  }

  return { repos, truncated, visited }
}

/**
 * Run one git command and resolve with `{ code, stdout, stderr, timedOut, overflow }`.
 * Never rejects: a missing git binary is just `code: null` plus `error`.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ timeoutMs?: number, maxBytes?: number }} [options]
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean, overflow: boolean, error?: string }>}
 */
export function runGit(cwd, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULTS.repoTimeoutMs
  const maxBytes = options.maxBytes ?? DEFAULTS.maxStatusBytes
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn('git', args, {
        cwd,
        windowsHide: true,
        // 先净化残缺的 GIT_CONFIG_* 注入，再叠加本模块自己的固定项。
        env: {
          ...sanitizeGitEnv(),
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
        },
      })
    } catch (error) {
      resolvePromise({ code: null, stdout: '', stderr: '', timedOut: false, overflow: false, error: String(error?.message ?? error) })
      return
    }

    let stdout = ''
    let stderr = ''
    let overflow = false
    let settled = false
    let timer = null

    const finish = (code, timedOut, error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolvePromise({ code, stdout, stderr, timedOut, overflow, ...(error ? { error } : {}) })
    }

    child.stdout?.on('data', (chunk) => {
      if (overflow) return
      stdout += chunk.toString('utf8')
      if (stdout.length > maxBytes) {
        overflow = true
        try { child.kill() } catch { /* already gone */ }
      }
    })
    child.stderr?.on('data', (chunk) => {
      // stderr is only ever a diagnostic here; cap it too.
      if (stderr.length < 8192) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => finish(null, false, String(error?.message ?? error)))
    child.on('close', (code) => finish(typeof code === 'number' ? code : null, false))

    timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish(null, true)
    }, timeoutMs)
    if (typeof timer?.unref === 'function') timer.unref()
  })
}

/**
 * Parse `git status --porcelain=v1 -z` records.
 * With `--no-renames` each record is `XY <path>` with a NUL terminator.
 * @param {string} raw
 * @returns {Array<{ code: string, path: string }>}
 */
export function parseStatusZ(raw) {
  const rows = []
  if (typeof raw !== 'string' || raw === '') return rows
  for (const record of raw.split('\0')) {
    if (record.length < 4) continue
    const code = record.slice(0, 2)
    rows.push({ code, path: record.slice(3) })
  }
  return rows
}

/** True for the porcelain pairs git reports as an unresolved conflict. */
export function isConflictCode(code) {
  const index = code[0] ?? ' '
  const worktree = code[1] ?? ' '
  return index === 'U' || worktree === 'U' || (index === 'A' && worktree === 'A') || (index === 'D' && worktree === 'D')
}

/**
 * Classify one porcelain status code pair.
 *
 * Note the two dimensions are independent: `MM` is one *entry* that is staged
 * AND still has an unstaged edit, so the caller counts both sides and counts
 * the entry once. This helper names the dominant bucket for single-value use.
 * @param {string} code two characters, e.g. `M `, ` M`, `??`, `UU`
 * @returns {'staged'|'unstaged'|'untracked'|'conflicted'}
 */
export function classifyCode(code) {
  const index = code[0] ?? ' '
  const worktree = code[1] ?? ' '
  if (index === '?' && worktree === '?') return 'untracked'
  if (isConflictCode(code)) return 'conflicted'
  if (index !== ' ' && index !== '?') return 'staged'
  return 'unstaged'
}

/**
 * Parse `git rev-list --left-right --count @{u}...HEAD` → `{ behind, ahead }`.
 * @param {string} raw
 * @returns {{ behind: number, ahead: number }|null}
 */
export function parseAheadBehind(raw) {
  const match = String(raw ?? '').trim().match(/^(\d+)\s+(\d+)$/)
  if (!match) return null
  return { behind: Number(match[1]), ahead: Number(match[2]) }
}

/**
 * Read one repository: branch, upstream divergence, changed-path counts.
 * @param {string} dir repository working tree
 * @param {{ timeoutMs?: number, maxBytes?: number, root?: string }} [options]
 * @returns {Promise<object>} a row ready for the UI (`error` set when git failed)
 */
export async function readRepo(dir, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULTS.repoTimeoutMs
  const maxBytes = options.maxBytes ?? DEFAULTS.maxStatusBytes
  const root = options.root ?? dir
  const row = {
    path: dir,
    name: basename(dir) || dir,
    relPath: toRel(root, dir),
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
  }

  const branch = await runGit(dir, ['symbolic-ref', '--short', '-q', 'HEAD'], { timeoutMs, maxBytes: 4096 })
  if (branch.code === 0) {
    row.branch = branch.stdout.trim() || null
  } else {
    const head = await runGit(dir, ['rev-parse', '--short', 'HEAD'], { timeoutMs, maxBytes: 4096 })
    if (head.code === 0) {
      row.branch = head.stdout.trim() || null
      row.detached = true
    }
  }

  const status = await runGit(dir, ['status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=normal'], { timeoutMs, maxBytes })
  if (status.timedOut) {
    row.error = 'git-status-timeout'
    return row
  }
  if (status.overflow) {
    row.error = 'git-status-too-large'
    return row
  }
  if (status.code !== 0) {
    row.error = firstLine(status.stderr) || 'git-status-failed'
    return row
  }

  for (const entry of parseStatusZ(status.stdout)) {
    const index = entry.code[0] ?? ' '
    const worktree = entry.code[1] ?? ' '
    if (index === '?' && worktree === '?') {
      row.untracked += 1
    } else if (isConflictCode(entry.code)) {
      row.conflicted += 1
    } else {
      // Both sides count: `MM` is staged AND still edited in the working tree.
      if (index !== ' ' && index !== '?') row.staged += 1
      if (worktree !== ' ' && worktree !== '?') row.unstaged += 1
    }
    row.changed += 1
    if (row.files.length < FILE_SAMPLE) row.files.push(entry.path)
    else row.filesTruncated = true
  }

  const divergence = await runGit(dir, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], { timeoutMs, maxBytes: 4096 })
  if (divergence.code === 0) {
    const parsed = parseAheadBehind(divergence.stdout)
    if (parsed) {
      row.behind = parsed.behind
      row.ahead = parsed.ahead
    }
  }
  return row
}

/**
 * Scan a whole workspace.
 *
 * Not a thrower: an unusable root comes back as `{ ok: false, reason }`, a
 * failing repository as a row carrying `error`. The caller (panel or tool)
 * always has something to render.
 *
 * @param {string} root
 * @param {{ maxDepth?: number, maxDirs?: number, maxRepos?: number, repoTimeoutMs?: number, totalBudgetMs?: number, concurrency?: number }} [options]
 * @returns {Promise<object>}
 */
export async function scanWorkspace(root, options = {}) {
  const startedAt = Date.now()
  const target = resolve(String(root ?? ''))
  const budget = options.totalBudgetMs ?? DEFAULTS.totalBudgetMs
  let stats
  try {
    stats = statSync(target)
  } catch (error) {
    return {
      ok: false,
      root: target,
      reason: 'root-unreadable',
      detail: String(error?.message ?? error),
      repos: [],
      totals: emptyTotals(),
      truncated: false,
      scannedDirs: 0,
      elapsedMs: Date.now() - startedAt,
      at: new Date().toISOString(),
    }
  }
  if (!stats.isDirectory()) {
    return {
      ok: false,
      root: target,
      reason: 'root-not-a-directory',
      detail: null,
      repos: [],
      totals: emptyTotals(),
      truncated: false,
      scannedDirs: 0,
      elapsedMs: Date.now() - startedAt,
      at: new Date().toISOString(),
    }
  }

  const found = discoverRepos(target, options)
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 8))
  const rows = new Array(found.repos.length).fill(null)
  let cursor = 0

  const worker = async () => {
    while (cursor < found.repos.length) {
      const index = cursor
      cursor += 1
      const dir = found.repos[index]
      if (Date.now() - startedAt > budget) {
        rows[index] = {
          path: dir,
          name: basename(dir) || dir,
          relPath: toRel(target, dir),
          branch: null,
          detached: false,
          ahead: 0, behind: 0,
          staged: 0, unstaged: 0, untracked: 0, conflicted: 0, changed: 0,
          files: [], filesTruncated: false,
          error: 'budget',
        }
        continue
      }
      try {
        rows[index] = await readRepo(dir, {
          root: target,
          timeoutMs: options.repoTimeoutMs ?? DEFAULTS.repoTimeoutMs,
        })
      } catch (error) {
        rows[index] = {
          path: dir,
          name: basename(dir) || dir,
          relPath: toRel(target, dir),
          branch: null,
          detached: false,
          ahead: 0, behind: 0,
          staged: 0, unstaged: 0, untracked: 0, conflicted: 0, changed: 0,
          files: [], filesTruncated: false,
          error: String(error?.message ?? error),
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, found.repos.length) }, worker))

  const repos = rows.filter(Boolean)
  return {
    ok: true,
    root: target,
    reason: null,
    detail: null,
    repos,
    totals: totalOf(repos),
    truncated: found.truncated,
    scannedDirs: found.visited,
    elapsedMs: Date.now() - startedAt,
    at: new Date().toISOString(),
  }
}

/** Sum the per-repository counts into the numbers the bar shows. */
export function totalOf(repos) {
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

function emptyTotals() {
  return { repos: 0, changed: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, ahead: 0, behind: 0, failing: 0 }
}

function toRel(root, dir) {
  const rel = relative(root, dir)
  return rel === '' ? '.' : rel.split('\\').join('/')
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
}
