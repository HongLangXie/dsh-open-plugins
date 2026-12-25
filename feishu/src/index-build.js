/**
 * Build the Feishu note index by walking the folder tree.
 *
 * Bounded by design: a huge drive must not turn one tool call into a hundred API round-trips.
 * Defaults are 40 folders / 800 notes / depth 4, and the result says whether it was truncated so
 * the caller knows the index is partial instead of assuming completeness.
 */
import { notebookEntry, noteEntry } from './index-store.js'

export const DEFAULT_MAX_FOLDERS = 300
export const DEFAULT_MAX_NOTES = 2000
export const DEFAULT_MAX_DEPTH = 8

/**
 * @param {{ api: object, rootToken?: string, maxFolders?: number, maxNotes?: number, maxDepth?: number, now?: number }} options
 * @returns {Promise<{ root: string, notebooks: object[], notes: object[], generatedAt: number, dirty: boolean, truncated: boolean, requests: number }>}
 */
export async function buildIndex({
  api,
  rootToken = '',
  maxFolders = DEFAULT_MAX_FOLDERS,
  maxNotes = DEFAULT_MAX_NOTES,
  maxDepth = DEFAULT_MAX_DEPTH,
  now = Date.now(),
} = {}) {
  if (!api || typeof api.listFiles !== 'function') throw new Error('buildIndex: 需要 api.listFiles')
  const folderLimit = Math.max(1, Math.min(1000, Number(maxFolders) || DEFAULT_MAX_FOLDERS))
  const noteLimit = Math.max(1, Math.min(5000, Number(maxNotes) || DEFAULT_MAX_NOTES))
  const depthLimit = Math.max(0, Math.min(10, Number(maxDepth) || DEFAULT_MAX_DEPTH))

  const notebooks = []
  const notes = []
  const seen = new Set()
  const queue = [{ token: String(rootToken || ''), path: '', depth: 0 }]
  let folders = 0
  let requests = 0
  let truncated = false

  while (queue.length) {
    if (folders >= folderLimit || notes.length >= noteLimit) { truncated = true; break }
    const node = queue.shift()
    const key = node.token || '(root)'
    if (seen.has(key)) continue
    seen.add(key)
    folders += 1
    let files = []
    try {
      requests += 1
      const listing = await api.listFiles({ folderToken: node.token || undefined, pageSize: 200 })
      files = Array.isArray(listing?.files) ? listing.files : []
    } catch {
      continue // One unreadable folder must not stop the whole walk.
    }
    for (const file of files) {
      const token = String(file?.token ?? '')
      if (!token) continue
      const type = String(file?.type ?? '')
      if (type === 'folder') {
        const entry = notebookEntry({ token, name: file.name, parentToken: node.token, parentPath: node.path })
        if (!notebooks.some((item) => item.token === entry.token)) notebooks.push(entry)
        if (node.depth < depthLimit) queue.push({ token, path: entry.path, depth: node.depth + 1 })
        else truncated = truncated || false
        continue
      }
      if (notes.length >= noteLimit) { truncated = true; break }
      notes.push(noteEntry({
        token,
        title: file.name,
        notebookToken: node.token,
        notebookPath: node.path,
        type,
        updatedAt: file.updatedAt ?? null,
      }))
    }
  }

  // 记下租户域名，HTML 视图据此拼 https://<domain>/docx/<token> 的直链。
  const domain = await detectDomain(api, notes)
  return { root: String(rootToken || ''), domain, notebooks, notes, generatedAt: now, dirty: false, truncated, requests }
}

/**
 * Ask the API for one document's URL and keep its origin, e.g. `https://xxx.feishu.cn`.
 * A failure here is not an error: the HTML view simply renders plain titles instead of links.
 */
async function detectDomain(api, notes) {
  if (!api || typeof api.resolveDoc !== 'function' || !notes.length) return ''
  for (const note of notes.slice(0, 3)) {
    try {
      const meta = await api.resolveDoc({ token: note.id, docType: 'docx' })
      const url = meta && meta.url ? String(meta.url) : ''
      const match = url.match(/^https?:\/\/([^/]+)/)
      if (match) return match[1]
    } catch {
      // try the next note; a missing URL is not a failure of the index
    }
  }
  return ''
}

/** How stale an index may be before it is worth rebuilding on demand. */
export const DEFAULT_STALE_MS = 30 * 60 * 1000

export function needsRebuild(index, { now = Date.now(), staleMs = DEFAULT_STALE_MS } = {}) {
  if (!index || !Array.isArray(index.notes)) return true
  if (index.dirty === true) return true
  if (!index.generatedAt) return true
  return now - Number(index.generatedAt) > staleMs
}
