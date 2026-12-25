/**
 * Pure helpers: note paths, and the shapes Youdao's listing endpoints answer in.
 *
 * No fs, no network, no state - so these are the cheapest things to test and the
 * safest place to put "what does this payload field mean" decisions. Kept apart
 * from `client.js` so that file stays the thin request/response layer.
 */

/** `/a//b/` -> `/a/b`; always absolute, never trailing except the root. */
export function normalizePath(value) {
  const raw = typeof value === 'string' ? value.trim().replace(/\\/g, '/') : ''
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  const collapsed = withSlash.replace(/\/{2,}/g, '/')
  if (collapsed === '/' || collapsed === '') return '/'
  return collapsed.replace(/\/+$/, '')
}

/** Last segment of a path; `''` for the root. */
export function lastSegment(value) {
  const normalized = normalizePath(value)
  if (normalized === '/') return ''
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

/** Parent directory of a path; the root's parent is the root. */
export function parentPath(value) {
  const normalized = normalizePath(value)
  if (normalized === '/') return '/'
  const index = normalized.lastIndexOf('/')
  return index <= 0 ? '/' : normalized.slice(0, index)
}

/** Join a directory path and an entry name. */
export function joinPath(dirPath, name) {
  const dir = normalizePath(dirPath)
  const leaf = typeof name === 'string' ? name.replace(/^\/+/, '') : ''
  if (!leaf) return dir
  return dir === '/' ? `/${leaf}` : `${dir}/${leaf}`
}

/** Epoch millis (or seconds) -> ISO text, `null` when it is not a timestamp. */
export function toIso(value) {
  if (value === null || value === undefined || value === '') return null
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return null
  // Some fields are seconds, some are milliseconds; 1e12 ms is 2001, so
  // anything smaller can only be seconds.
  const millis = ms < 1e12 ? ms * 1000 : ms
  const date = new Date(millis)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/**
 * `fileEntry.dir` is a boolean "is a directory" flag in the personal API (the
 * reference tools read it that way). A few payloads also carry `isDir`, so both
 * shapes are accepted rather than guessing from the name.
 * @param {object} entry
 */
export function isDirEntry(entry) {
  return entry?.dir === true || entry?.dir === 1 || entry?.isDir === true || entry?.isDir === 1
}

/**
 * Flatten the several shapes `getByPath` / `listPageByParentId` answer with:
 * `{ fileEntry }`, `{ entries: [{ fileEntry }] }`, `{ fileEntries: [...] }`.
 * @param {any} json
 * @returns {Array<{ id: string, name: string, isDir: boolean, modifiedAt: string|null, createdAt: string|null }>}
 */
export function entriesOf(json) {
  const out = []
  const seen = new Set()
  const push = (candidate) => {
    const entry = candidate?.fileEntry ?? candidate
    if (!entry || typeof entry !== 'object') return
    const id = typeof entry.id === 'string' ? entry.id : null
    if (!id || seen.has(id)) return
    seen.add(id)
    out.push({
      id,
      name: typeof entry.name === 'string' ? entry.name : '',
      isDir: isDirEntry(entry),
      modifiedAt: toIso(entry.modifyTimeForSort ?? entry.modifyTime ?? entry.mtime),
      createdAt: toIso(entry.createTimeForSort ?? entry.createTime ?? entry.ctime),
    })
  }
  if (json && typeof json === 'object') {
    if (Array.isArray(json.entries)) for (const item of json.entries) push(item)
    if (Array.isArray(json.fileEntries)) for (const item of json.fileEntries) push(item)
    if (json.fileEntry) push(json.fileEntry)
  }
  return out
}
