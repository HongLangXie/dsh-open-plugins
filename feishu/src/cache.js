/**
 * Local content cache for the 「飞书」 tab.
 *
 * The point of the cache is the reading experience: Feishu is the storage, but a panel that
 * re-downloads a 200 KB document every time you click it is unusable over a VPN. So the host
 * keeps the last fetched body under `<DSH_HOME>/feishu/cache/<docId>.json`, serves it while it
 * is younger than the TTL, and lets the user force a refresh or clear the cache.
 *
 * Everything here is bounded and total: a missing/corrupt entry reads as "no cache", writes
 * are best-effort, and clearing only ever touches files this module wrote (one flat directory,
 * names sanitised, no recursion into user data).
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_TTL_MINUTES = 30
export const MIN_TTL_MINUTES = 1
export const MAX_TTL_MINUTES = 7 * 24 * 60
/** A single cached document is capped so one huge doc cannot fill the disk. */
export const MAX_ENTRY_BYTES = 4 * 1024 * 1024
export const CACHE_DIR = 'cache'

export function cacheDir(dshHome) {
  return path.join(dshHome, 'feishu', CACHE_DIR)
}

/** Clamp whatever the settings hold into a legal TTL, in minutes. */
export function normalizeTtlMinutes(value) {
  const minutes = Number(value)
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_TTL_MINUTES
  return Math.min(MAX_TTL_MINUTES, Math.max(MIN_TTL_MINUTES, Math.round(minutes)))
}

/** Doc ids are opaque tokens; keep only safe characters so a key can never escape the dir. */
export function cacheKeyOf(id) {
  const text = String(id ?? '').trim()
  if (!text) return ''
  return text.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128)
}

export function cachePath(dshHome, id) {
  const key = cacheKeyOf(id)
  if (!key) return ''
  return path.join(cacheDir(dshHome), `${key}.json`)
}

/**
 * Read one entry. Returns `{ title, content, fetchedAt, bytes }` or null.
 * A corrupt entry is treated as absent (and left for `clearCache` to reap).
 */
export async function readCacheEntry(dshHome, id) {
  const file = cachePath(dshHome, id)
  if (!file) return null
  try {
    const raw = await readFile(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.content !== 'string') return null
    return {
      title: typeof parsed.title === 'string' ? parsed.title : '',
      content: parsed.content,
      fetchedAt: Number(parsed.fetchedAt) || 0,
      bytes: raw.length,
    }
  } catch {
    return null
  }
}

/** Best-effort write; oversized content is skipped (the panel then just re-fetches). */
export async function writeCacheEntry(dshHome, id, { title = '', content = '', now = Date.now() } = {}) {
  const file = cachePath(dshHome, id)
  if (!file) return { ok: false, reason: 'bad-id' }
  const text = String(content ?? '')
  if (!text) return { ok: false, reason: 'empty' }
  const payload = JSON.stringify({ title: String(title ?? ''), content: text, fetchedAt: now })
  if (payload.length > MAX_ENTRY_BYTES) return { ok: false, reason: 'too-large' }
  try {
    await mkdir(cacheDir(dshHome), { recursive: true })
    await writeFile(file, payload, 'utf8')
    return { ok: true, bytes: payload.length }
  } catch {
    return { ok: false, reason: 'write-failed' }
  }
}

/** `{ entries, bytes, entriesOlderThanTtl }` — the numbers behind the panel's cache line. */
export async function cacheStatus(dshHome, ttlMinutes = DEFAULT_TTL_MINUTES, now = Date.now()) {
  const dir = cacheDir(dshHome)
  const ttlMs = normalizeTtlMinutes(ttlMinutes) * 60_000
  let names = []
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith('.json'))
  } catch {
    return { entries: 0, bytes: 0, stale: 0, ttlMinutes: normalizeTtlMinutes(ttlMinutes) }
  }
  let bytes = 0
  let stale = 0
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      const info = await stat(file)
      bytes += info.size
      const parsed = JSON.parse(await readFile(file, 'utf8'))
      const fetchedAt = Number(parsed?.fetchedAt) || 0
      if (!fetchedAt || now - fetchedAt > ttlMs) stale += 1
    } catch {
      stale += 1
    }
  }
  return { entries: names.length, bytes, stale, ttlMinutes: normalizeTtlMinutes(ttlMinutes) }
}

/** Remove cache entries (all, or only those older than `ttlMinutes`). Never throws. */
export async function clearCache(dshHome, { olderThanMs = null } = {}, now = Date.now()) {
  const dir = cacheDir(dshHome)
  let names = []
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith('.json'))
  } catch {
    return { removed: 0, bytes: 0 }
  }
  let removed = 0
  let bytes = 0
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      const info = await stat(file)
      if (olderThanMs !== null) {
        const parsed = JSON.parse(await readFile(file, 'utf8'))
        const fetchedAt = Number(parsed?.fetchedAt) || 0
        if (fetchedAt && now - fetchedAt <= olderThanMs) continue
      }
      await rm(file, { force: true })
      removed += 1
      bytes += info.size
    } catch {
      // Ignore one bad entry; the rest still get cleaned.
    }
  }
  return { removed, bytes }
}
