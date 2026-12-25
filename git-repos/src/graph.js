/**
 * Commit graph: the data the History tab draws as lanes.
 *
 * Why the host computes the lanes: the client bundle is a single file under a
 * size limit, and a lane assignment is a pure function that needs tests. It is
 * computed here (`layoutCommits`) and shipped row by row:
 *
 *   lane        the column this commit sits in
 *   merges      columns that end here (a branch joined this line)
 *   parents     column each parent continues in (index 0 = the first parent)
 *   verticals   columns that keep running below this row
 *   width       total columns for this row
 *
 * `--all` is deliberate: "看合并和更新情况" means other branches' merges are
 * part of the picture, not just the current branch. `--topo-order` guarantees
 * a parent never appears before its child, which is what makes the layout
 * below valid.
 */
import { resolveTarget } from './target.js'
import { failed, firstLine, safe, TIMEOUT_MS, MAX_LOG_BYTES } from './op-common.js'
import { runGit } from './scan.js'
import { runRemoteBatch, shellQuote } from './remote.js'

/** One commit line; `%x1f` between fields, `-z` between records. */
export const GRAPH_FORMAT = '%H%x1f%P%x1f%an%x1f%ad%x1f%D%x1f%s%x1f%b'
const GRAPH_LIMIT_DEFAULT = 60
const GRAPH_LIMIT_MAX = 300

/** `%D` decorations → a plain list of names (`HEAD -> work`, `origin/work`, `tag: v1`). */
export function parseRefs(raw) {
  return String(raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * `git log -z --pretty=format:<GRAPH_FORMAT>` → commits, newest first.
 * A truncated tail is dropped rather than invented.
 * @param {string} stdout
 * @param {boolean} [truncated]
 */
export function parseGraphLog(stdout, truncated = false) {
  const records = String(stdout ?? '').split('\0')
  if (truncated && records.length > 0) records.pop()
  const commits = []
  for (const record of records) {
    const row = record.replace(/^\n/, '').replace(/\r$/, '')
    if (row === '') continue
    const parts = row.split('\x1f')
    const hash = (parts[0] ?? '').trim()
    if (!/^[0-9a-f]{4,64}$/i.test(hash)) continue
    commits.push({
      hash,
      short: hash.slice(0, 7),
      parents: (parts[1] ?? '').split(' ').map((p) => p.trim()).filter(Boolean),
      author: parts[2] ?? '',
      date: parts[3] ?? '',
      refs: parseRefs(parts[4]),
      subject: parts[5] ?? '',
      body: (parts.slice(6).join('\x1f') ?? '').replace(/\s+$/, ''),
    })
  }
  return commits
}

/**
 * Assign every commit a lane and the segments each row must draw.
 *
 * The state is a list of "expected hashes" per column: a column waits for the
 * commit that will occupy it next. A commit takes the leftmost column already
 * waiting for it (or a free one); its first parent keeps that column, extra
 * parents open (or reuse) a column to the right, and any other column that was
 * waiting for this commit is freed — that is a branch joining this line.
 *
 * @param {Array<{hash:string, parents:string[]}>} commits newest first, topo order
 * @param {number} [maxLanes] safety cap; extra lanes are folded to the last column
 * @returns {Array<object>} rows carrying `lane / merges / parents / verticals / width`
 */
export function layoutCommits(commits, maxLanes = 24) {
  const columns = []
  const rows = []
  let width = 1

  for (const commit of commits) {
    const waiting = []
    for (let i = 0; i < columns.length; i += 1) if (columns[i] === commit.hash) waiting.push(i)
    let lane = waiting.length > 0 ? waiting[0] : columns.indexOf(null)
    if (lane < 0) {
      lane = columns.length
      columns.push(null)
    }
    if (lane >= maxLanes) lane = maxLanes - 1

    const parents = Array.isArray(commit.parents) ? commit.parents.filter(Boolean) : []
    const parentColumns = []
    if (parents.length === 0) {
      columns[lane] = null
    } else {
      columns[lane] = parents[0]
      parentColumns.push(lane)
      for (const parent of parents.slice(1)) {
        let target = columns.indexOf(parent)
        if (target < 0) {
          const free = columns.indexOf(null)
          if (free >= 0 && free < maxLanes) {
            columns[free] = parent
            target = free
          } else if (columns.length < maxLanes) {
            columns.push(parent)
            target = columns.length - 1
          } else {
            target = lane
          }
        }
        parentColumns.push(target)
      }
    }

    // Other columns waiting for this commit end here (a visible merge-in).
    const merges = waiting.slice(1)
    for (const column of merges) columns[column] = null

    const verticals = []
    for (let i = 0; i < columns.length; i += 1) if (columns[i] !== null) verticals.push(i)
    width = Math.max(width, lane + 1, ...parentColumns.map((c) => c + 1), ...verticals.map((c) => c + 1))

    rows.push({
      hash: commit.hash,
      short: commit.short || commit.hash.slice(0, 7),
      parents: parentColumns,
      merges,
      verticals,
      lane,
      width,
      refs: commit.refs || [],
      author: commit.author || '',
      date: commit.date || '',
      subject: commit.subject || '',
      body: commit.body || '',
    })
  }
  // A stable width keeps the gutter from jumping between rows.
  return rows.map((row) => ({ ...row, width }))
}

/**
 * Read the graph of one repository (local or remote workspace).
 * @param {string} repo panel-supplied repository path
 * @param {number} [limit]
 */
export const graphOf = safe(async (repo, limit) => {
  const target = resolveTarget(repo)
  if (!target.ok) return target
  const count = Math.min(Math.max(Math.floor(Number(limit) || GRAPH_LIMIT_DEFAULT), 1), GRAPH_LIMIT_MAX)
  const args = ['log', '--all', '--topo-order', '-z', '-n', String(count), '--date=short',
    '--pretty=format:' + GRAPH_FORMAT]

  if (!target.remote) {
    const out = await runGit(target.root, args, { timeoutMs: TIMEOUT_MS, maxBytes: MAX_LOG_BYTES })
    // An overflowed read is still useful data: git was killed mid-record, so the
    // parsed tail is dropped and the answer says `truncated`.
    if (out.overflow) return { ok: true, commits: parseGraphLog(out.stdout, true), truncated: true }
    if (out.code !== 0) {
      if (/does not have any commits/i.test(out.stderr)) return { ok: true, commits: [], truncated: false }
      return out.error ? failed('git-missing', firstLine(out.error))
        : out.timedOut ? failed('git-timeout', 'git log timed out')
          : failed('git-failed', firstLine(out.stderr))
    }
    return { ok: true, commits: parseGraphLog(out.stdout, false), truncated: false }
  }

  const batch = await runRemoteBatch(
    { info: target.remote.info, remotePath: target.remote.remoteDir },
    [{ id: 'gr', cmd: `git --no-pager -c color.ui=false ${args.map(shellQuote).join(' ')}`, maxBytes: MAX_LOG_BYTES }],
  )
  if (!batch.ok) return failed(batch.error, batch.detail)
  const spec = batch.results.gr
  if (!spec || spec.code !== 0) {
    if (spec && /does not have any commits/i.test(spec.stderr)) return { ok: true, commits: [], truncated: false }
    return failed('git-failed', firstLine(spec?.stderr ?? 'git log'))
  }
  return { ok: true, commits: parseGraphLog(spec.stdout, spec.truncated), truncated: Boolean(spec.truncated) }
})

export { GRAPH_LIMIT_DEFAULT, GRAPH_LIMIT_MAX }
