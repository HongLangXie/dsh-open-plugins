/**
 * Primitives shared by the local (`gitops.js`) and remote (`remote-git.js`)
 * halves of the actionable surface.
 *
 * Everything here is deliberately pure or read-only: no git process, no
 * network. That keeps the two halves using the SAME timeout constants, the
 * same path proof, the same branch whitelist and the same failure shape —
 * otherwise a remote bug and a local bug would look different to the panel.
 */
import { isAbsolute, relative, resolve } from 'node:path'

export const TIMEOUT_MS = 15_000
/** push / pull talk to a remote; 15s would abort a healthy fetch. */
export const NETWORK_TIMEOUT_MS = 60_000
export const SMALL_BYTES = 64 * 1024
/** `status -z` on a huge tree — same cap `scan.js` uses. */
export const MAX_STATUS_BYTES = 4 * 1024 * 1024
export const MAX_DIFF_BYTES = 256_000
export const MAX_LOG_BYTES = 512 * 1024
export const MAX_UNTRACKED_BYTES = 65_536
export const MAX_MESSAGE_CHARS = 5_000
/** Remote round trips are expensive; give the whole batch its own ceiling. */
export const REMOTE_TIMEOUT_MS = 30_000
export const REMOTE_NETWORK_TIMEOUT_MS = 120_000

/** Branch names we are willing to hand to git as one argument. */
export const BRANCH_PATTERN = /^[A-Za-z0-9._/-]+$/
/** A commit-ish we are willing to hand to git as one argument. */
export const HASH_PATTERN = /^[0-9a-f]{4,64}$/i

/** First non-empty line, trimmed — the shape every `detail` field has. */
export function firstLine(value) {
  return String(value ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
}

export const failed = (error, detail = '') => ({ ok: false, error, detail: String(detail ?? '') })
export const internal = (error) => failed('internal', firstLine(error?.message ?? error))

/**
 * Wrap an implementation so a throw can never reach the host. Every export is
 * `safe(impl)` — that is what makes "never throws" true rather than remembered.
 * @param {(...args: any[]) => any} impl
 */
export function safe(impl) {
  return async (...args) => {
    try {
      return await impl(...args)
    } catch (error) {
      return internal(error)
    }
  }
}

/**
 * Prove a local argument is a repository working tree. `.git` may be a
 * directory (normal checkout) or a file (worktree / submodule).
 * @param {string} repo
 */
export function resolveLocalRepo(repo) {
  if (typeof repo !== 'string' || repo.trim() === '') return failed('bad-repo', 'repo must be a directory path')
  let root
  try {
    root = resolve(repo.trim())
  } catch (error) {
    return failed('bad-repo', firstLine(error?.message ?? error))
  }
  return { ok: true, root }
}

/**
 * Resolve one user-supplied path and prove it stays inside `root`. Absolute
 * paths are refused rather than resolved: the client speaks in repository-
 * relative paths, so anything else is a bug or an escape attempt.
 * @param {string} root absolute repository root
 * @param {string} path repository-relative path
 */
export function resolvePath(root, path) {
  if (typeof path !== 'string') return failed('bad-path', 'path must be a string')
  const raw = path.trim()
  if (raw === '') return failed('bad-path', 'empty path')
  if (isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) return failed('bad-path', raw)
  if (raw.split(/[\\/]+/).includes('..')) return failed('outside-repo', raw)

  let abs
  try {
    abs = resolve(root, raw)
  } catch (error) {
    return failed('bad-path', firstLine(error?.message ?? error))
  }
  const rel = relative(root, abs)
  // `rel === ''` is the repository root itself, which is still inside.
  if (rel.startsWith('..') || isAbsolute(rel)) return failed('outside-repo', raw)
  const posix = rel.split('\\').join('/')
  return { ok: true, rel: posix === '' ? '.' : posix, abs }
}

/** Resolve a whole list, failing on the first bad entry. */
export function resolvePaths(root, paths) {
  if (!Array.isArray(paths)) return failed('bad-path', 'paths must be an array')
  const rels = []
  for (const entry of paths) {
    const checked = resolvePath(root, entry)
    if (!checked.ok) return checked
    rels.push(checked.rel)
  }
  return { ok: true, rels }
}

/**
 * The remote counterpart of `resolvePath`: paths crossing the SSH boundary are
 * POSIX and must stay relative, with no `..` segment and no leading slash.
 * @param {string} path repository-relative path
 */
export function resolveRemotePath(path) {
  if (typeof path !== 'string') return failed('bad-path', 'path must be a string')
  const raw = path.trim().replace(/\\/g, '/')
  if (raw === '') return failed('bad-path', 'empty path')
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return failed('bad-path', raw)
  if (raw.split('/').includes('..')) return failed('outside-repo', raw)
  return { ok: true, rel: raw.replace(/^\.\//, '') || '.' }
}

/** The remote counterpart of `resolvePaths`. */
export function resolveRemotePaths(paths) {
  if (!Array.isArray(paths)) return failed('bad-path', 'paths must be an array')
  const rels = []
  for (const entry of paths) {
    const checked = resolveRemotePath(entry)
    if (!checked.ok) return checked
    rels.push(checked.rel)
  }
  return { ok: true, rels }
}

/** `1..200`, default 30 — a log request must never ask git for "everything". */
export function clampLimit(value) {
  if (value === null || value === undefined || value === '') return 30
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 30
  return Math.min(Math.max(Math.floor(parsed), 1), 200)
}

/** Trim, then check the `[A-Za-z0-9._/-]` whitelist plus the shapes git rejects. */
export function validBranch(name) {
  if (typeof name !== 'string') return null
  const value = name.trim()
  if (value === '' || value.length > 200) return null
  if (!BRANCH_PATTERN.test(value)) return null
  if (value.startsWith('-') || value.startsWith('/')) return null
  if (value.includes('..') || value.includes('//')) return null
  if (value.endsWith('/') || value.endsWith('.')) return null
  return value
}

/** True when a text diff carries git's binary notice (or a raw NUL). */
export function isBinaryDiff(text) {
  return text.includes('\0') || /^Binary files .* differ$/m.test(text)
}

/** Turn a failed `runGit`-shaped result into the `{ ok:false }` shape. */
export function failureOf(result, what) {
  if (result.error) return failed('git-missing', firstLine(result.error))
  if (result.timedOut) return failed('git-timeout', `${what} timed out`)
  if (result.overflow) return failed('git-too-large', `${what} output too large`)
  return failed('git-failed', firstLine(result.stderr))
}

/**
 * Render an untracked file the way a diff would: a `+++ b/<path>` header and
 * every line prefixed with `+`. Binary files carry no useful text.
 * Pure: the caller reads the bytes (locally or over SSH).
 * @param {string} rel repository-relative path
 * @param {Buffer} buffer file head
 * @param {number} size full file size in bytes
 * @param {number} [limit] how many bytes the head may hold
 */
export function untrackedDiffText(rel, buffer, size, limit = MAX_UNTRACKED_BYTES) {
  if (buffer.includes(0)) return { ok: true, text: '', truncated: false, binary: true }
  const lines = buffer.toString('utf8').split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const prefixed = lines.map((line) => '+' + line.replace(/\r$/, ''))
  return {
    ok: true,
    text: ['+++ b/' + rel, ...prefixed].join('\n') + '\n',
    truncated: size > limit,
    binary: false,
  }
}

/**
 * Render an untracked DIRECTORY the way a diff would: one `+` line per file.
 *
 * git reports a brand-new directory as a single `?? dir/` record, and `head`
 * cannot read a directory — without this the panel answered `not-a-file` for
 * every new folder, which is the "new files cannot be opened" complaint.
 * @param {string} rel repository-relative directory path
 * @param {string[]} entries file paths relative to `rel`
 * @param {boolean} [truncated] the listing hit its cap
 */
export function untrackedDirText(rel, entries, truncated = false) {
  const base = String(rel ?? '').replace(/\/+$/, '')
  const rows = (Array.isArray(entries) ? entries : [])
    .map((entry) => String(entry ?? '').replace(/^\.\//, ''))
    .sort((a, b) => a.localeCompare(b))
    .map((entry) => '+' + entry)
  const head = ['+++ b/' + base + '/', '+（新目录，共 ' + rows.length + ' 个文件）']
  return { ok: true, text: head.concat(rows).join('\n') + '\n', truncated: truncated === true, binary: false }
}

/**
 * Split `git status` rows into the three things "discard" can mean for a path:
 * restore it from the index (tracked), unstage it and delete it (staged as new,
 * no HEAD copy), or just delete it (untracked). Shared by both halves so the
 * local and SSH paths can never disagree about what is safe to remove.
 * @param {{code:string, path:string}[]} rows
 */
export function classifyDiscardRows(rows) {
  const untracked = [], added = [], tracked = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.code === '??') untracked.push(row.path)
    else if ((row.code[0] ?? ' ') === 'A') added.push(row.path)
    else tracked.push(row.path)
  }
  return { untracked, added, tracked }
}

/** One branch row from `for-each-ref` output; shared by both halves. */
export function parseBranchRows(raw, current) {
  const local = []
  for (const line of String(raw ?? '').split('\n')) {
    const row = line.replace(/\r$/, '')
    if (row === '') continue
    const parts = row.split('\x1f')
    const name = (parts[0] ?? '').trim()
    if (name === '') continue
    const upstream = (parts[1] ?? '').trim()
    local.push({ name, current: name === current, upstream: upstream === '' ? null : upstream })
  }
  return local
}
