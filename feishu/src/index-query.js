/**
 * Document-oriented lookup.
 *
 * Code is navigated by directory, so its index is a tree. Notes are not: what you remember is
 * "roughly when", "about what", "in which notebook" — and the same note may answer several
 * topics. So lookup here is **faceted** (text + notebook + age) and the document is organised
 * by recency, notebook, and topic rather than by path depth.
 */
import { keywordsOf } from './index-store.js'

/**
 * Match one note against a text needle.
 *
 * @returns {{ score: number, why: string } | null}
 */
function scoreNote(note, needle) {
  const title = String(note.title ?? '')
  const lower = title.toLowerCase()
  if (!needle) return { score: 1, why: 'facet-only' }
  if (lower === needle) return { score: 100, why: 'exact-title' }
  if (lower.startsWith(needle)) return { score: 80, why: 'title-prefix' }
  if (lower.includes(needle)) return { score: 60, why: 'title-substring' }
  const tokens = keywordsOf(needle)
  if (tokens.length) {
    const haystack = lower + ' ' + (note.keywords ?? []).join(' ')
    if (tokens.every((token) => haystack.includes(token))) return { score: 40, why: 'keyword' }
  }
  if (String(note.notebookPath ?? '').toLowerCase().includes(needle)) return { score: 20, why: 'notebook' }
  return null
}

/** Parse the `updatedAt` a file listing gives us into epoch ms, or `null`. */
export function updatedMsOf(note) {
  const raw = note?.updatedAt ?? note?.updated_at ?? null
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw === 'number') return raw > 1e12 ? raw : raw * 1000
  const text = String(raw)
  if (/^\d+$/.test(text)) return text.length > 10 ? Number(text) : Number(text) * 1000
  const parsed = Date.parse(text)
  return Number.isNaN(parsed) ? null : parsed
}

/**
 * Faceted lookup over the index.
 *
 * @param {{ notes?: object[] }} index
 * @param {string} query free text (may be empty when a facet is given)
 * @param {{ limit?: number, notebook?: string, sinceDays?: number, now?: number, newestFirst?: boolean }} [options]
 * @returns {Array<object>} hits with `score` / `why`, newest first when no text is given
 */
export function queryIndex(index, query, options = {}) {
  const needle = String(query ?? '').trim().toLowerCase()
  const notebook = String(options.notebook ?? '').trim().toLowerCase()
  const sinceDays = Number(options.sinceDays)
  const now = Number(options.now) || Date.now()
  if (!needle && !notebook && !(sinceDays > 0)) return []

  const limit = Math.max(1, Math.min(100, Number(options.limit) || 20))
  const cutoff = sinceDays > 0 ? now - sinceDays * 24 * 60 * 60 * 1000 : null
  const hits = []
  for (const note of Array.isArray(index?.notes) ? index.notes : []) {
    if (notebook && !String(note.notebookPath ?? '').toLowerCase().includes(notebook)) continue
    if (cutoff !== null) {
      const at = updatedMsOf(note)
      if (at === null || at < cutoff) continue
    }
    const scored = scoreNote(note, needle)
    if (!scored) continue
    hits.push({ ...note, ...scored })
  }
  hits.sort((left, right) => right.score - left.score
    || (updatedMsOf(right) ?? 0) - (updatedMsOf(left) ?? 0)
    || String(left.title).localeCompare(String(right.title)))
  return hits.slice(0, limit)
}

/** Reverse index: keyword → how many notes use it (and up to three example titles). */
export function topicIndex(index, { limit = 20, minNotes = 2 } = {}) {
  const map = new Map()
  for (const note of Array.isArray(index?.notes) ? index.notes : []) {
    for (const word of note.keywords ?? []) {
      if (!map.has(word)) map.set(word, { word, count: 0, samples: [] })
      const entry = map.get(word)
      entry.count += 1
      if (entry.samples.length < 3) entry.samples.push(note.title)
    }
  }
  return [...map.values()]
    .filter((entry) => entry.count >= minNotes && entry.word.length > 1)
    .sort((left, right) => right.count - left.count || left.word.localeCompare(right.word))
    .slice(0, limit)
}

/** Notes worth a look: duplicates, untitled, empty-looking, or unusually long. */
export function qualityIssues(index, { maxChars = 120000 } = {}) {
  const notes = Array.isArray(index?.notes) ? index.notes : []
  const byTitle = new Map()
  for (const note of notes) {
    const title = String(note.title ?? '').trim()
    if (!byTitle.has(title)) byTitle.set(title, [])
    byTitle.get(title).push(note)
  }
  const duplicates = [...byTitle.entries()].filter(([title, list]) => title && list.length > 1)
    .map(([title, list]) => ({ title, ids: list.map((note) => note.id), count: list.length }))
  const untitled = notes.filter((note) => !String(note.title ?? '').trim())
  const huge = notes.filter((note) => Number(note.chars) > maxChars).map((note) => ({ title: note.title, chars: note.chars }))
  return { duplicates, untitled, huge }
}
