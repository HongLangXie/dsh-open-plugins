/**
 * SQL and row mapping for local read-only mode.
 *
 * Everything here is a **plain `SELECT`** on the client's databases: the FTS5
 * tables are read as ordinary tables, because `MATCH` / `snippet()` need the
 * client's private `simple` tokenizer and fail with
 * `no such tokenizer: simple`. Searches therefore use `LIKE` (measured ~10 ms
 * for the whole 48 MB search db on the machine this was built against).
 *
 * Traps encoded here, learned from the real 8.x schema:
 *   - `contenttable.title` is the title **at index time** and disagrees with
 *     `note.title` often; titles always come from `main`.
 *   - `note.size` is not the body length in characters (for `domain=1` it is the
 *     file size in bytes); never derive `totalChars` from it.
 *   - `file_type` in the search db is not the "is a directory" flag; directories
 *     live in `note_book`, not `note`.
 */
export const LOCAL_DEFAULT_LIST_LIMIT = 30
export const LOCAL_MAX_LIST_LIMIT = 200
export const LOCAL_DEFAULT_SEARCH_LIMIT = 20
export const LOCAL_MAX_SEARCH_LIMIT = 100

/** Unix **seconds** (the client's `modifyTime`) -> ISO, `null` when unusable. */
export function secondsToIso(value) {
  if (value === null || value === undefined || value === '') return null
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return null
  const millis = numeric < 1e12 ? numeric * 1000 : numeric
  const date = new Date(millis)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** Quote `%`, `_` and `\` so a user's search text is matched literally. */
export function escapeLike(value) {
  return String(value ?? '').replace(/[\\%_]/g, (match) => `\\${match}`)
}

/**
 * The hit plus 60 characters on each side. `snippet()` is unusable (private
 * tokenizer), and fetching whole bodies just to show a window is wasteful, so
 * this runs after the one content column has been read for the hit row.
 */
export function snippetAround(text, needle, radius = 60) {
  const body = typeof text === 'string' ? text : ''
  const wanted = String(needle ?? '')
  if (!body || !wanted) return ''
  const index = body.toLowerCase().indexOf(wanted.toLowerCase())
  if (index < 0) return ''
  const start = Math.max(0, index - radius)
  const end = Math.min(body.length, index + wanted.length + radius)
  return body.slice(start, end)
}

/** All folders, including trashed ones (used to resolve names of old notes). */
export function readNotebookRows(db) {
  return db.prepare('SELECT fileId, title, parentId, del, modifyTime FROM note_book').all()
}

/** `fileId -> row`; a plain Map keeps lookups O(1) for every list/search row. */
export function notebookIndexFrom(rows) {
  return new Map(rows.map((row) => [String(row.fileId), row]))
}

/** Notebook title for a note's `parentId`, `null` for the root/orphans. */
export function notebookTitleOf(byId, parentId) {
  if (!parentId) return null
  const row = byId.get(String(parentId))
  return row && row.title !== null && row.title !== undefined ? String(row.title) : null
}

/**
 * Resolve `notebook` (fileId or a case-insensitive title substring) to the set
 * of folder ids to filter on. `null` means "no filter"; an empty set means the
 * filter matched nothing and the caller should return `[]`.
 */
export function resolveNotebookIds(rows, filter) {
  const text = typeof filter === 'string' ? filter.trim() : ''
  if (!text) return null
  const exact = rows.find((row) => String(row.fileId) === text)
  if (exact) return new Set([String(exact.fileId)])
  const needle = text.toLowerCase()
  return new Set(rows
    .filter((row) => String(row.title ?? '').toLowerCase().includes(needle))
    .map((row) => String(row.fileId)))
}

/** Direct note count per folder (not recursive: `childCount` is separate). */
export function countNotesByParent(db, includeTrash = false) {
  const sql = `SELECT parentId, COUNT(*) AS count FROM note${includeTrash ? '' : ' WHERE del = 0'} GROUP BY parentId`
  const counts = new Map()
  for (const row of db.prepare(sql).all()) {
    if (row.parentId !== null && row.parentId !== undefined) counts.set(String(row.parentId), Number(row.count) || 0)
  }
  return counts
}

/**
 * Depth-first folder tree.
 *
 * Siblings are sorted by title (then fileId) so output is stable; a trashed
 * folder is skipped unless `includeTrash`, and its children become roots rather
 * than disappearing. A corrupt cycle is broken by the `seen` guard.
 * @param {{ rows: Array<object>, noteCounts: Map<string, number>, includeTrash?: boolean }} input
 */
export function buildNotebookTree(input) {
  const usable = (input.rows ?? []).filter((row) => input.includeTrash || Number(row.del) !== 1)
  const byId = new Map(usable.map((row) => [String(row.fileId), row]))
  const childrenOf = new Map()
  const roots = []
  for (const row of usable) {
    const parentId = row.parentId === null || row.parentId === undefined ? '' : String(row.parentId)
    if (parentId && byId.has(parentId)) {
      if (!childrenOf.has(parentId)) childrenOf.set(parentId, [])
      childrenOf.get(parentId).push(row)
    } else {
      roots.push(row)
    }
  }
  const compare = (left, right) => String(left.title ?? '').localeCompare(String(right.title ?? ''), 'zh-Hans-CN')
    || String(left.fileId).localeCompare(String(right.fileId))
  const out = []
  const seen = new Set()
  const walk = (row, depth) => {
    const id = String(row.fileId)
    if (seen.has(id)) return
    seen.add(id)
    const children = (childrenOf.get(id) ?? []).sort(compare)
    out.push({
      fileId: id,
      title: row.title === null || row.title === undefined ? null : String(row.title),
      // The virtual root is not part of the answer, so a top-level folder's
      // parent is reported as null instead of an id the caller cannot resolve.
      parentId: depth === 0 ? null : String(row.parentId),
      depth,
      noteCount: input.noteCounts?.get(id) ?? 0,
      childCount: children.length,
    })
    for (const child of children) walk(child, depth + 1)
  }
  for (const row of roots.sort(compare)) walk(row, 0)
  // A parent cycle leaves nodes unreachable from any root; still show them once.
  for (const row of usable.sort(compare)) if (!seen.has(String(row.fileId))) walk(row, 0)
  return out
}

/**
 * One page of notes from `main`, newest first.
 *
 * @param {object} db main handle
 * @param {{ parentIds?: Set<string>|null, q?: string, sinceSec?: number|null, untilSec?: number|null,
 *   includeTrash?: boolean, limit?: number, offset?: number }} options
 */
export function queryListNotes(db, options = {}) {
  const clauses = []
  const params = []
  const parentIds = options.parentIds ?? null
  if (parentIds && parentIds.size === 0) return []
  if (parentIds) {
    clauses.push(`n.parentId IN (${[...parentIds].map(() => '?').join(',')})`)
    params.push(...parentIds)
  }
  if (!options.includeTrash) clauses.push('n.del = 0')
  if (options.q) {
    clauses.push("n.title LIKE ? ESCAPE '\\'")
    params.push(`%${escapeLike(options.q)}%`)
  }
  if (Number.isFinite(options.sinceSec)) {
    clauses.push('n.modifyTime >= ?')
    params.push(options.sinceSec)
  }
  if (Number.isFinite(options.untilSec)) {
    clauses.push('n.modifyTime <= ?')
    params.push(options.untilSec)
  }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
  const limit = Math.max(1, Math.min(LOCAL_MAX_LIST_LIMIT, Number(options.limit) || LOCAL_DEFAULT_LIST_LIMIT))
  const offset = Math.max(0, Math.trunc(Number(options.offset) || 0))
  const sql = 'SELECT n.fileId, n.title, n.parentId, n.modifyTime, n.domain, n.size'
    + ` FROM note n${where} ORDER BY n.modifyTime DESC, n.fileId ASC LIMIT ? OFFSET ?`
  return db.prepare(sql).all(...params, limit, offset)
}

/** Which of these notes have non-empty content? One batched query, never N+1. */
export function hasBodySet(contentDb, fileIds) {
  const ids = [...new Set((fileIds ?? []).map(String))]
  if (!ids.length) return new Set()
  const placeholders = ids.map(() => '?').join(',')
  const rows = contentDb.prepare(
    `SELECT fileId FROM contenttable WHERE fileId IN (${placeholders}) AND content IS NOT NULL AND length(content) > 0`,
  ).all(...ids)
  return new Set(rows.map((row) => String(row.fileId)))
}

/** One note row, or `null` when the id is not a note (folders are not notes). */
export function findNoteRow(db, fileId) {
  return db.prepare(
    'SELECT fileId, title, parentId, modifyTime, domain, size, entryPath, encrypted, del'
    + ' FROM note WHERE fileId = ? LIMIT 1',
  ).get(String(fileId)) ?? null
}

/** Body text from the content db; `''` when the row exists but is empty/missing. */
export function bodyTextOf(contentDb, fileId) {
  const row = contentDb.prepare('SELECT content FROM contenttable WHERE fileId = ? LIMIT 1').get(String(fileId))
  return typeof row?.content === 'string' ? row.content : ''
}

function normalizeSearchRow(row) {
  return {
    fileId: String(row.file_id ?? row.fileId ?? ''),
    title: row.file_title ?? row.title ?? null,
    parentId: row.folder_id ?? null,
    modifiedTime: row.modified_time ?? null,
    content: typeof row.file_content === 'string' ? row.file_content : (typeof row.content === 'string' ? row.content : ''),
  }
}

/**
 * `LIKE` over the search db's ordinary table (not its FTS table).
 * `deleted` is 0/NULL on live rows in the observed schema, so both are accepted.
 */
export function querySearchDb(db, options = {}) {
  const clauses = ["file_content LIKE ? ESCAPE '\\'", '(deleted IS NULL OR deleted = 0)']
  const params = [`%${escapeLike(options.q)}%`]
  const notebookIds = options.notebookIds ?? null
  if (notebookIds) {
    if (notebookIds.size === 0) return []
    clauses.push(`folder_id IN (${[...notebookIds].map(() => '?').join(',')})`)
    params.push(...notebookIds)
  }
  const limit = Math.max(1, Math.min(LOCAL_MAX_SEARCH_LIMIT, Number(options.limit) || LOCAL_DEFAULT_SEARCH_LIMIT))
  const sql = 'SELECT file_id, file_title, folder_id, modified_time, file_content'
    + ` FROM file_content_table WHERE ${clauses.join(' AND ')} ORDER BY modified_time DESC LIMIT ?`
  return db.prepare(sql).all(...params, limit).map(normalizeSearchRow)
}

/**
 * Fallback when the search db is missing: scan the content db's FTS5 table as a
 * plain table. `LIMIT` is deliberately larger than the caller's page because
 * hydration may drop trashed/other-folder rows afterwards.
 */
export function queryContentDb(db, options = {}) {
  // Bound the fallback harder than the search-db path: each row carries the full
  // body, and the whole point of the fallback is a missing/stale search index.
  const limit = Math.max(1, Math.min(200, (Number(options.limit) || LOCAL_DEFAULT_SEARCH_LIMIT) * 5))
  const rows = db.prepare("SELECT fileId, content FROM contenttable WHERE content LIKE ? ESCAPE '\\' LIMIT ?")
    .all(`%${escapeLike(options.q)}%`, limit)
  return rows.map((row) => normalizeSearchRow({ fileId: row.fileId, content: row.content }))
}

function notesByIds(main, ids) {
  if (!ids.length) return new Map()
  const placeholders = ids.map(() => '?').join(',')
  const rows = main.prepare(
    `SELECT fileId, title, parentId, modifyTime, del FROM note WHERE fileId IN (${placeholders})`,
  ).all(...ids)
  return new Map(rows.map((row) => [String(row.fileId), row]))
}

/**
 * Join search hits back to `main` (title/notebook/time) and cut snippets.
 *
 * `main` is authoritative for titles (the search db's `file_title` may lag) and
 * for `del`, so trashed hits are dropped here even when they came from the
 * content fallback, which has no `deleted` column of its own.
 */
export function hydrateSearchRows(input) {
  const rows = input.rows ?? []
  const ids = [...new Set(rows.map((row) => row.fileId).filter(Boolean))]
  const byId = notesByIds(input.main, ids)
  const notebookIds = input.notebookIds ?? null
  const out = []
  for (const row of rows) {
    const note = byId.get(row.fileId) ?? null
    if (note && Number(note.del) === 1) continue
    const parentId = note?.parentId ?? row.parentId ?? null
    if (notebookIds && !(parentId && notebookIds.has(String(parentId)))) continue
    out.push({
      fileId: row.fileId,
      title: note?.title ?? row.title ?? null,
      notebook: notebookTitleOf(input.notebookById ?? new Map(), parentId),
      updatedAt: secondsToIso(note?.modifyTime ?? row.modifiedTime),
      snippet: snippetAround(row.content, input.q),
    })
  }
  return out
}
