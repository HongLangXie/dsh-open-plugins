/**
 * Local ↔ remote (upstream) comparison: what VS Code's Source Control shows as
 * "incoming / outgoing" plus the files that differ.
 *
 * Two rules keep this from becoming a network problem:
 *   1. `git fetch` is the only networked step, it is OPTIONAL (`fetch: true`),
 *      bounded by a timeout, and a failure is a VALUE (`fetchError`) — the
 *      comparison then runs against the refs the repository already has.
 *   2. No upstream (or a detached HEAD) is `upstream: null`, not an error:
 *      a local-only repository simply has nothing to compare with.
 *
 * Remote workspaces do the identical work over ssh: an optional fetch batch,
 * then one batch for counters, both commit lists and the file diff.
 */
import { resolveTarget } from './target.js'
import {
  failed, firstLine, safe,
  MAX_DIFF_BYTES, MAX_LOG_BYTES, NETWORK_TIMEOUT_MS, REMOTE_NETWORK_TIMEOUT_MS,
  REMOTE_TIMEOUT_MS, TIMEOUT_MS,
  resolvePath, resolveRemotePath,
} from './op-common.js'
import { runGit } from './scan.js'
import { runRemoteBatch, shellQuote } from './remote.js'

const LIST_LIMIT = 20
const FILE_LIMIT = 200
const COMMIT_FORMAT = '%h%x1f%s%x1f%an%x1f%ad'

/** `git log -z --pretty=format:%h%x1f%s%x1f%an%x1f%ad` → rows. */
export function parseCommitList(stdout, truncated = false) {
  const records = String(stdout ?? '').split('\0')
  if (truncated && records.length > 0) records.pop()
  const rows = []
  for (const record of records) {
    const line = record.replace(/^\n/, '').replace(/\r$/, '')
    if (line === '') continue
    const parts = line.split('\x1f')
    if (!parts[0]) continue
    rows.push({ short: parts[0], subject: parts[1] ?? '', author: parts[2] ?? '', date: parts[3] ?? '' })
  }
  return rows
}

/** `git diff --name-status --no-renames` → `[{ status, path }]`. */
export function parseNameStatus(stdout) {
  const rows = []
  for (const line of String(stdout ?? '').split('\n')) {
    const row = line.replace(/\r$/, '')
    if (row === '') continue
    const tab = row.indexOf('\t')
    if (tab < 1) continue
    rows.push({ status: row.slice(0, tab).trim() || 'M', path: row.slice(tab + 1) })
    if (rows.length >= FILE_LIMIT) break
  }
  return rows
}

/** `rev-list --left-right --count @{u}...HEAD` → `{ behind, ahead }`. */
function parseCounts(raw) {
  const match = String(raw ?? '').trim().match(/^(\d+)\s+(\d+)$/)
  if (!match) return { behind: 0, ahead: 0 }
  return { behind: Number(match[1]), ahead: Number(match[2]) }
}

const emptySync = (extra = {}) => ({
  ok: true,
  upstream: null,
  ahead: 0,
  behind: 0,
  outgoing: [],
  incoming: [],
  files: [],
  fetched: false,
  fetchError: null,
  at: new Date().toISOString(),
  ...extra,
})

/**
 * Compare one repository with its upstream.
 * @param {string} repo panel-supplied repository path
 * @param {{ fetch?:boolean, fetchTimeoutMs?:number }} [options]
 */
export const syncOf = safe(async (repo, options = {}) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  const wantFetch = options.fetch === true

  if (!target.remote) return syncLocal(target.root, wantFetch, options)
  return syncRemote(target, wantFetch, options)
})

async function syncLocal(root, wantFetch, options) {
  const upstreamOut = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { timeoutMs: TIMEOUT_MS, maxBytes: 4096 })
  if (upstreamOut.code !== 0) return emptySync()
  const upstream = upstreamOut.stdout.trim()
  if (upstream === '') return emptySync()

  let fetched = false
  let fetchError = null
  if (wantFetch) {
    const fetchedOut = await runGit(root, ['fetch', '--prune', '--quiet'], {
      timeoutMs: options.fetchTimeoutMs ?? NETWORK_TIMEOUT_MS,
      maxBytes: 64 * 1024,
    })
    fetched = fetchedOut.code === 0
    if (!fetched) {
      fetchError = fetchedOut.timedOut ? 'git fetch timed out'
        : firstLine(fetchedOut.stderr) || firstLine(fetchedOut.error) || 'git fetch failed'
    }
  }

  const value = emptySync({ upstream, fetched, fetchError, at: new Date().toISOString() })

  const counts = await runGit(root, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], { timeoutMs: TIMEOUT_MS, maxBytes: 4096 })
  if (counts.code === 0) {
    const parsed = parseCounts(counts.stdout)
    value.behind = parsed.behind
    value.ahead = parsed.ahead
  }

  const outgoing = await runGit(root, ['log', '-z', '-n', String(LIST_LIMIT), '--date=short', '--pretty=format:' + COMMIT_FORMAT, '@{u}..HEAD'], { timeoutMs: TIMEOUT_MS, maxBytes: MAX_LOG_BYTES })
  if (outgoing.code === 0) value.outgoing = parseCommitList(outgoing.stdout, outgoing.overflow)

  const incoming = await runGit(root, ['log', '-z', '-n', String(LIST_LIMIT), '--date=short', '--pretty=format:' + COMMIT_FORMAT, 'HEAD..@{u}'], { timeoutMs: TIMEOUT_MS, maxBytes: MAX_LOG_BYTES })
  if (incoming.code === 0) value.incoming = parseCommitList(incoming.stdout, incoming.overflow)

  const files = await runGit(root, ['diff', '--name-status', '--no-renames', 'HEAD', '@{u}'], { timeoutMs: TIMEOUT_MS, maxBytes: MAX_LOG_BYTES })
  if (files.code === 0) value.files = parseNameStatus(files.stdout)

  return value
}

async function syncRemote(target, wantFetch, options) {
  const context = { info: target.remote.info, remotePath: target.remote.remoteDir }
  let fetched = false
  let fetchError = null

  if (wantFetch) {
    const fetchedBatch = await runRemoteBatch(context, [{
      id: 'ft',
      cmd: 'git --no-pager -c color.ui=false fetch --prune --quiet',
      maxBytes: 64 * 1024,
    }], { timeoutMs: options.fetchTimeoutMs ?? REMOTE_NETWORK_TIMEOUT_MS })
    if (fetchedBatch.ok) {
      const spec = fetchedBatch.results.ft
      fetched = Boolean(spec && spec.code === 0)
      if (!fetched) fetchError = firstLine(spec?.stderr ?? '') || 'git fetch failed'
    } else {
      fetchError = fetchedBatch.detail || fetchedBatch.error
    }
  }

  const batch = await runRemoteBatch(context, [
    { id: 'up', cmd: "git --no-pager -c color.ui=false rev-parse --abbrev-ref --symbolic-full-name '@{u}'" },
    { id: 'ab', cmd: "git --no-pager -c color.ui=false rev-list --left-right --count '@{u}...HEAD'" },
    { id: 'out', cmd: `git --no-pager -c color.ui=false log -z -n ${LIST_LIMIT} --date=short --pretty=format:${shellQuote(COMMIT_FORMAT)} '@{u}..HEAD'`, maxBytes: MAX_LOG_BYTES },
    { id: 'in', cmd: `git --no-pager -c color.ui=false log -z -n ${LIST_LIMIT} --date=short --pretty=format:${shellQuote(COMMIT_FORMAT)} 'HEAD..@{u}'`, maxBytes: MAX_LOG_BYTES },
    { id: 'fl', cmd: `git --no-pager -c color.ui=false diff --name-status --no-renames HEAD '@{u}'`, maxBytes: MAX_LOG_BYTES },
  ], { timeoutMs: REMOTE_TIMEOUT_MS })
  if (!batch.ok) return failed(batch.error, batch.detail)

  const upSpec = batch.results.up
  const upstream = upSpec && upSpec.code === 0 ? upSpec.stdout.trim() : ''
  if (!upstream) return emptySync({ fetched, fetchError, at: new Date().toISOString() })

  const value = emptySync({ upstream, fetched, fetchError, at: new Date().toISOString() })
  const ab = batch.results.ab
  if (ab && ab.code === 0) {
    const parsed = parseCounts(ab.stdout)
    value.behind = parsed.behind
    value.ahead = parsed.ahead
  }
  const out = batch.results.out
  if (out && out.code === 0) value.outgoing = parseCommitList(out.stdout, out.truncated)
  const inc = batch.results.in
  if (inc && inc.code === 0) value.incoming = parseCommitList(inc.stdout, inc.truncated)
  const fl = batch.results.fl
  if (fl && fl.code === 0) value.files = parseNameStatus(fl.stdout)
  return value
}

/**
 * One file's diff between the working tree and the upstream tip — what would
 * change here if the incoming commits were pulled.
 * @param {string} repo
 * @param {string} path repository-relative path
 */
export const upstreamDiffOf = safe(async (repo, path) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target

  if (!target.remote) {
    const checked = resolvePath(target.root, path)
    if (!checked.ok) return checked
    const upstream = await runGit(target.root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { timeoutMs: TIMEOUT_MS, maxBytes: 4096 })
    if (upstream.code !== 0 || upstream.stdout.trim() === '') return failed('no-upstream', 'HEAD has no upstream branch')
    const out = await runGit(target.root, ['diff', '--no-color', '--no-ext-diff', '-U3', 'HEAD', '@{u}', '--', checked.rel], {
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_DIFF_BYTES,
    })
    if (out.code !== 0) return failed('git-failed', firstLine(out.stderr))
    if (out.overflow) return { ok: true, text: out.stdout.slice(0, MAX_DIFF_BYTES), truncated: true, binary: false }
    return { ok: true, text: out.stdout, truncated: false, binary: out.stdout.includes('\0') }
  }

  const checked = resolveRemotePath(path)
  if (!checked.ok) return checked
  const batch = await runRemoteBatch(
    { info: target.remote.info, remotePath: target.remote.remoteDir },
    [{
      id: 'ud',
      cmd: `git --no-pager -c color.ui=false diff --no-color --no-ext-diff -U3 HEAD '@{u}' -- ${shellQuote(checked.rel)}`,
      maxBytes: MAX_DIFF_BYTES,
    }],
  )
  if (!batch.ok) return failed(batch.error, batch.detail)
  const spec = batch.results.ud
  if (!spec || spec.code !== 0) return failed('git-failed', firstLine(spec?.stderr ?? 'git diff'))
  if (spec.truncated) return { ok: true, text: spec.stdout.slice(0, MAX_DIFF_BYTES), truncated: true, binary: false }
  return { ok: true, text: spec.stdout, truncated: false, binary: spec.stdout.includes('\0') }
})

export { LIST_LIMIT, FILE_LIMIT }
