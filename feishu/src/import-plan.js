/**
 * Apply a migration plan: create the notebook tree, then one document per note.
 *
 * The plan is data (`import-plan-v2.json`), so the executor stays dumb and restartable:
 *   - folders are created once and remembered in a state file (`import-state-v2.json`);
 *   - a note is skipped when a document with the same title already exists in its folder,
 *     so re-running after a failure never duplicates anything;
 *   - `limit` bounds how many notes one call creates, so a big migration is a few calls, not one
 *     long one that could time out half-way;
 *   - retiring the old documents is a separate, confirm-gated step done after the import is whole.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fail } from './register.js'

export const DEFAULT_LIMIT = 20
export const MAX_LIMIT = 60

export function planPath(dshHome) {
  return path.join(dshHome, 'feishu', 'import-plan-v2.json')
}

export function statePath(dshHome) {
  return path.join(dshHome, 'feishu', 'import-state-v2.json')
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

/** Normalise the notebook path of a plan note into `['技术', '嵌入式MCU']`. */
export function segmentsOf(note) {
  const raw = Array.isArray(note?.boxPath) ? note.boxPath : String(note?.boxPath ?? '').split(' / ')
  return raw.map((part) => String(part ?? '').trim()).filter(Boolean)
}

/**
 * Create every folder of the plan (root first), remembering tokens so a rerun reuses them.
 *
 * @returns {Promise<{ created: number, reused: number, tokens: Record<string, string> }>}
 */
export async function ensureFolders({ api, plan, state, onFolder, onFolderToken }) {
  const tokens = state.folderTokens ?? {}
  const wanted = new Set()
  for (const note of plan.notes ?? []) {
    const parts = segmentsOf(note)
    for (let depth = 1; depth <= parts.length; depth += 1) wanted.add(parts.slice(0, depth).join(' / '))
  }
  // 根文件夹（计划里的 `root`，如「飞书笔记」）作为所有路径的第一级
  const rootName = String(plan.root ?? '').trim()
  let created = 0
  let reused = 0
  if (rootName) {
    if (tokens[rootName]) reused += 1
    else {
      const folder = await api.createFolder({ name: rootName })
      tokens[rootName] = folder.token
      created += 1
      if (typeof onFolderToken === 'function') await onFolderToken(rootName, folder.token)
    }
  }
  const paths = [...wanted].sort((left, right) => left.split(' / ').length - right.split(' / ').length)
  for (const full of paths) {
    if (tokens[full]) { reused += 1; continue }
    const parentOf = full.split(' / ').slice(0, -1)
    const parentKey = parentOf.join(' / ')
    const parentToken = parentKey ? tokens[parentKey] : (rootName ? tokens[rootName] : '')
    if (parentKey && !parentToken) throw fail({ code: 'parent-missing', message: `父文件夹没建好：${parentKey}` }, '建笔记本')
    const name = full.split(' / ').pop()
    const folder = await api.createFolder({ name, folderToken: parentToken || undefined })
    tokens[full] = folder.token
    created += 1
    // 立即落盘：网络中途失败后重跑不会再次创建同名文件夹（2026-11-06 的真事故）
    if (typeof onFolderToken === 'function') await onFolderToken(full, folder.token)
    if (typeof onFolder === 'function') await onFolder(full, folder.token)
  }
  return { created, reused, tokens }
}

/** Titles already present in a folder, so a rerun skips them instead of duplicating. */
export async function titlesIn({ api, folderToken }) {
  try {
    const listing = await api.listFiles({ folderToken: folderToken || undefined, pageSize: 200 })
    return new Set((listing?.files ?? []).map((file) => String(file?.name ?? '').trim()))
  } catch {
    return new Set()
  }
}

/**
 * Create up to `limit` notes.
 *
 * @returns {Promise<{ created: number, skipped: number, failed: { title: string, error: string }[], doneTitles: string[] }>}
 */
export async function createNotes({ api, plan, state, limit = DEFAULT_LIMIT, onNote }) {
  const tokens = state.folderTokens ?? {}
  const finished = new Set(state.done ?? [])
  let created = 0
  let skipped = 0
  const failed = []
  const doneTitles = []
  const existingCache = new Map()

  for (const note of plan.notes ?? []) {
    if (created >= limit) break
    const parts = segmentsOf(note)
    const folderKey = parts.join(' / ')
    const key = `${folderKey}\u0000${note.title}`
    if (finished.has(key)) { skipped += 1; continue }
    const folderToken = tokens[folderKey] || (plan.root ? tokens[String(plan.root)] : '')
    if (!existingCache.has(folderKey)) {
      existingCache.set(folderKey, await titlesIn({ api, folderToken }))
    }
    if (existingCache.get(folderKey).has(String(note.title).trim())) {
      finished.add(key)
      skipped += 1
      continue
    }
    try {
      const doc = await api.createDoc({ title: note.title, folderToken: folderToken || undefined })
      const body = String(note.body ?? '').trim()
      if (body) await api.appendText({ id: doc.documentId, text: body })
      finished.add(key)
      existingCache.get(folderKey).add(String(note.title).trim())
      created += 1
      doneTitles.push(`${folderKey} / ${note.title}`)
      if (typeof onNote === 'function') await onNote(note)
    } catch (error) {
      failed.push({ title: `${folderKey} / ${note.title}`, error: String(error?.message ?? error) })
      break // stop on the first real failure: usually a token/rate problem, and retrying in a loop is noise
    }
  }
  return { created, skipped, failed, doneTitles, finished: [...finished] }
}

/** Delete the old documents listed in `plan.retire` (tokens), tolerating "already gone". */
export async function retireDocuments({ api, plan }) {
  const retired = []
  const failed = []
  for (const item of plan.retire ?? []) {
    try {
      await api.deleteDoc({ id: item.id, docType: item.type ?? 'docx' })
      retired.push(item.id)
    } catch (error) {
      failed.push({ id: item.id, error: String(error?.message ?? error) })
    }
  }
  return { retired, failed }
}

export { readJson as readStateJson, writeJson as writeStateJson }
