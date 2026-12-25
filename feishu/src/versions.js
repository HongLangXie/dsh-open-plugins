/**
 * Version snapshots for overwrite writes.
 *
 * 保存 = 覆盖正文 (0.8.0) is what the user wants for editing, but a pure overwrite loses the
 * previous text with no undo. So before deleting anything we copy the old body into a sibling
 * document named `原标题 · 旧版 YYYY-MM-DD HH:mm`, then prune.
 *
 * Retention is **two-sided**, because copies cost cloud space:
 *   - at most `keep` snapshots per note (default 3), and
 *   - nothing older than `retentionDays` (default 7) survives, whatever the count says.
 * The sweep runs on save and looks at the whole folder, so snapshots left behind by notes you
 * no longer touch also disappear at the next save in that folder.
 *
 * Everything here is best effort: a failed snapshot or prune never blocks the save.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_KEEP_VERSIONS = 3
export const MAX_KEEP_VERSIONS = 20
export const DEFAULT_RETENTION_DAYS = 7
export const MAX_RETENTION_DAYS = 365
/** How often the background sweep is allowed to run, in hours (0 = never). 168h = weekly. */
export const DEFAULT_SWEEP_HOURS = 168
export const MAX_SWEEP_HOURS = 720
/** Marks a snapshot; the prune step only ever matches names built from this. */
export const VERSION_MARK = ' · 旧版 '
const STAMP_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/

export function normalizeKeepVersions(value) {
  const count = Number(value)
  if (!Number.isFinite(count) || count < 0) return DEFAULT_KEEP_VERSIONS
  return Math.min(MAX_KEEP_VERSIONS, Math.round(count))
}

/** `0` means "never expire by age" — only the count cap applies. */
export function normalizeRetentionDays(value) {
  const days = Number(value)
  if (!Number.isFinite(days) || days < 0) return DEFAULT_RETENTION_DAYS
  return Math.min(MAX_RETENTION_DAYS, Math.round(days))
}

/** `2026-11-03 16:40` in local time — sortable, and readable inside the Feishu list. */
export function versionStamp(now = Date.now()) {
  const date = new Date(now)
  const pad = (value) => (value < 10 ? '0' : '') + value
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function versionTitleOf(title, now = Date.now()) {
  const base = typeof title === 'string' && title.trim() ? title.trim() : '未命名笔记'
  return `${base}${VERSION_MARK}${versionStamp(now)}`
}

/** `{ token, name, type, base, at }` for one snapshot name; `null` when the name is not ours. */
export function parseVersionName(file) {
  const name = String(file?.name ?? '')
  const cut = name.lastIndexOf(VERSION_MARK)
  if (cut < 0) return null
  const base = name.slice(0, cut)
  const stamp = name.slice(cut + VERSION_MARK.length).trim()
  const match = STAMP_RE.exec(stamp)
  if (!match) return null
  const [, year, month, day, hour, minute] = match
  const at = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)).getTime()
  if (Number.isNaN(at)) return null
  return { token: String(file?.token ?? ''), name, type: file?.type ?? null, base, at }
}

/**
 * Decide what to delete. Grouped per original note so "keep 3" means 3 per note, not 3 in total.
 *
 * @param {Array<{token: string, name: string, type?: string}>} files listing of one folder
 * @param {{ keep?: number, retentionDays?: number, now?: number }} options
 * @returns {Array<{token: string, type: string, reason: 'count'|'age'}>}
 */
export function planPrune(files, { keep = DEFAULT_KEEP_VERSIONS, retentionDays = DEFAULT_RETENTION_DAYS, now = Date.now() } = {}) {
  const limit = normalizeKeepVersions(keep)
  const days = normalizeRetentionDays(retentionDays)
  const parsed = (Array.isArray(files) ? files : []).map(parseVersionName).filter(Boolean)
  const byBase = new Map()
  for (const entry of parsed) {
    if (!byBase.has(entry.base)) byBase.set(entry.base, [])
    byBase.get(entry.base).push(entry)
  }
  const doomed = new Map()
  const maxAgeMs = days > 0 ? days * 24 * 60 * 60 * 1000 : Infinity
  for (const group of byBase.values()) {
    group.sort((left, right) => right.at - left.at)
    group.forEach((entry, index) => {
      const tooOld = now - entry.at > maxAgeMs
      const overCount = index >= limit
      if (tooOld || overCount) doomed.set(entry.token, { token: entry.token, type: entry.type || 'docx', reason: tooOld ? 'age' : 'count' })
    })
  }
  return [...doomed.values()]
}

/**
 * Create one snapshot, then prune the folder.
 *
 * @returns {Promise<{ backupId: string, pruned: number, kept: number } | null>} `null` when there was
 *   nothing to snapshot, snapshots are off, or the copy failed (never throws).
 */
export async function snapshotVersion({
  api, text, title, folderToken = '', keep = DEFAULT_KEEP_VERSIONS, retentionDays = DEFAULT_RETENTION_DAYS, now = Date.now(),
} = {}) {
  const body = typeof text === 'string' ? text.trim() : ''
  if (!body || !api || typeof api.createDoc !== 'function') return null
  if (normalizeKeepVersions(keep) <= 0) return null
  let created
  try {
    created = await api.createDoc({ title: versionTitleOf(title, now), folderToken: folderToken || undefined })
    await api.appendText({ id: created.documentId, text: body })
  } catch {
    return null
  }
  let pruned = 0
  let kept = 1
  try {
    const listing = await api.listFiles({ folderToken: folderToken || undefined, pageSize: 100 })
    const files = Array.isArray(listing?.files) ? listing.files : []
    const doomed = planPrune(files, { keep, retentionDays, now })
    for (const entry of doomed) {
      try {
        await api.deleteDoc({ id: entry.token, docType: entry.type })
        pruned += 1
      } catch {
        // One stubborn copy is not worth failing a save; the next save tries again.
      }
    }
    const mine = files.map(parseVersionName).filter((entry) => entry && entry.base === (typeof title === 'string' && title.trim() ? title.trim() : '未命名笔记'))
    kept = Math.max(0, mine.length - doomed.filter((entry) => mine.some((item) => item.token === entry.token)).length)
  } catch {
    // Listing failed: the snapshot itself is safe, which is the important half.
  }
  return { backupId: String(created?.documentId ?? ''), kept, pruned }
}

// ---------- periodic sweep (so "3 份" cannot live forever) ----------

/** Folders where a snapshot was ever written, so the sweep knows what to look at. */
export function registryPath(dshHome) {
  return path.join(dshHome, 'feishu', 'version-folders.json')
}

export function sweepStatePath(dshHome) {
  return path.join(dshHome, 'feishu', 'version-sweep.json')
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 1)}\n`, 'utf8')
}

/** Register one folder ('' = the caller's root); idempotent and bounded to 50 entries. */
export async function rememberFolder(dshHome, folderToken = '') {
  const token = typeof folderToken === 'string' ? folderToken : ''
  try {
    const current = await readJson(registryPath(dshHome), { folders: [] })
    const folders = Array.isArray(current.folders) ? current.folders.filter((item) => typeof item === 'string') : []
    if (folders.includes(token)) return folders
    folders.push(token)
    await writeJson(registryPath(dshHome), { folders: folders.slice(-50) })
    return folders
  } catch {
    return []
  }
}

export async function readFolders(dshHome) {
  const current = await readJson(registryPath(dshHome), { folders: [] })
  return Array.isArray(current.folders) ? current.folders.filter((item) => typeof item === 'string') : []
}

/** Sweep every remembered folder: drop expired copies and the surplus beyond `keep`. */
export async function sweepVersions({ api, folders = [], keep = DEFAULT_KEEP_VERSIONS, retentionDays = DEFAULT_RETENTION_DAYS, now = Date.now() } = {}) {
  if (!api || typeof api.listFiles !== 'function') return { folders: 0, deleted: 0, expired: 0, overCount: 0 }
  const seen = new Set()
  let deleted = 0
  let expired = 0
  let overCount = 0
  for (const folder of [...new Set(folders)]) {
    if (seen.has(folder)) continue
    seen.add(folder)
    try {
      const listing = await api.listFiles({ folderToken: folder || undefined, pageSize: 100 })
      const files = Array.isArray(listing?.files) ? listing.files : []
      for (const entry of planPrune(files, { keep, retentionDays, now })) {
        try {
          await api.deleteDoc({ id: entry.token, docType: entry.type })
          deleted += 1
          if (entry.reason === 'age') expired += 1
          else overCount += 1
        } catch {
          // Try again on the next sweep; one copy is not worth failing the whole run.
        }
      }
    } catch {
      // A folder that cannot be listed now is retried next time.
    }
  }
  return { folders: seen.size, deleted, expired, overCount }
}

/** `{ lastAt }` of the last real sweep; used to decide "is it due?". */
export async function readSweepState(dshHome) {
  const state = await readJson(sweepStatePath(dshHome), { lastAt: 0 })
  return { lastAt: Number(state?.lastAt) || 0 }
}

export async function writeSweepState(dshHome, patch = {}) {
  try {
    const current = await readSweepState(dshHome)
    await writeJson(sweepStatePath(dshHome), { ...current, ...patch })
    return true
  } catch {
    return false
  }
}

/** Append one bounded log line so "why didn't it clean?" has an answer. */
export async function appendSweepLog(dshHome, line) {
  const file = path.join(dshHome, 'feishu', 'version-sweep.log')
  try {
    await mkdir(path.dirname(file), { recursive: true })
    let previous = ''
    try { previous = await readFile(file, 'utf8') } catch { previous = '' }
    const lines = previous.split(/\r?\n/).filter(Boolean)
    lines.push(`${new Date().toISOString()} ${line}`)
    await writeFile(file, `${lines.slice(-200).join('\n')}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * Is a sweep due? `0` hours means "never"; a missing `lastAt` (new install) is due immediately.
 * Kept here (not inside the service) so the weekly default is provably tested.
 */
export function isSweepDue({ lastAt = 0, hours = DEFAULT_SWEEP_HOURS, now = Date.now(), force = false } = {}) {
  if (force === true) return true
  const limit = Number(hours)
  if (!Number.isFinite(limit) || limit <= 0) return false
  const window = Math.min(MAX_SWEEP_HOURS, Math.round(limit)) * 60 * 60 * 1000
  if (!lastAt) return true
  return now - lastAt >= window
}
