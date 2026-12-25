/**
 * The Feishu **note index**: a local, rebuildable map of the notes so the agent can locate one
 * quickly instead of always hitting the global search API.
 *
 * Two files under `<DSH_HOME>/feishu/index/`:
 *   - `feishu-index.json` — machine-readable: notebooks (folders) + notes (id, title, path,
 *     type, updatedAt, chars, keywords) + `generatedAt` / `dirty`;
 *   - `INDEX.md` — the short usage note (what the fields mean, when to rebuild);
 *   - `RULES.md` — the writing rules the agent follows when it adds or reorganises notes.
 *
 * The index is **derived data**: Feishu stays the source of truth, so a stale or missing index
 * costs one rebuild and never data. Writes are atomic (temp file + rename) so a crash cannot
 * leave half an index behind.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const INDEX_VERSION = 1
export const INDEX_DIR = 'feishu/index'
/** A note's keywords are taken from its title: cheap, and titles are what people search. */
const STOPWORDS = new Set(['and', 'the', 'for', 'with', 'note', 'notes', 'md', 'doc', 'docx'])

export function indexDir(dshHome) {
  return path.join(dshHome, INDEX_DIR)
}

export function indexPath(dshHome) {
  return path.join(indexDir(dshHome), 'feishu-index.json')
}

export function indexDocPath(dshHome) {
  return path.join(indexDir(dshHome), 'INDEX.md')
}

export function indexRulesPath(dshHome) {
  return path.join(indexDir(dshHome), 'RULES.md')
}

export function emptyIndex() {
  return { version: INDEX_VERSION, generatedAt: 0, dirty: true, root: '', domain: '', notebooks: [], notes: [] }
}

/** Read the index; a missing or corrupt file reads as an empty (dirty) index. */
export async function readIndex(dshHome) {
  try {
    const raw = JSON.parse(await readFile(indexPath(dshHome), 'utf8'))
    if (!raw || typeof raw !== 'object') return emptyIndex()
    return {
      version: Number(raw.version) || INDEX_VERSION,
      generatedAt: Number(raw.generatedAt) || 0,
      dirty: raw.dirty === true,
      root: typeof raw.root === 'string' ? raw.root : '',
      domain: typeof raw.domain === 'string' ? raw.domain : '',
      notebooks: Array.isArray(raw.notebooks) ? raw.notebooks : [],
      notes: Array.isArray(raw.notes) ? raw.notes : [],
    }
  } catch {
    return emptyIndex()
  }
}

export async function writeIndex(dshHome, data) {
  const dir = indexDir(dshHome)
  await mkdir(dir, { recursive: true })
  const file = indexPath(dshHome)
  const temp = `${file}.tmp`
  const payload = JSON.stringify({
    version: INDEX_VERSION,
    generatedAt: Number(data.generatedAt) || Date.now(),
    dirty: data.dirty === true,
    root: String(data.root ?? ''),
    domain: String(data.domain ?? ''),
    notebooks: Array.isArray(data.notebooks) ? data.notebooks : [],
    notes: Array.isArray(data.notes) ? data.notes : [],
  }, null, 1)
  await writeFile(temp, payload, 'utf8')
  await rename(temp, file)
  return true
}

/** Mark the index stale after any write (create / move / delete / save). Never throws. */
export async function markIndexDirty(dshHome) {
  try {
    const index = await readIndex(dshHome)
    await writeIndex(dshHome, { ...index, dirty: true })
    return true
  } catch {
    return false
  }
}

/** Words worth matching on: split CJK into characters, latin into lowercase tokens. */
export function keywordsOf(title) {
  const text = String(title ?? '')
  const latin = (text.toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,}/g) ?? []).filter((word) => !STOPWORDS.has(word))
  const cjk = (text.match(/[\u4e00-\u9fa5]{2,}/g) ?? []).flatMap((run) => {
    const out = []
    for (let index = 0; index + 1 < run.length; index += 1) out.push(run.slice(index, index + 2))
    return out
  })
  return [...new Set([...latin, ...cjk])].slice(0, 24)
}

/** 把查询切成词（中文二元组 + 拉丁词），全部命中才算关键词命中——空格/下划线/中英混排都能对上。 */
function matchesAllTokens(note, needle) {
  const tokens = keywordsOf(needle)
  if (!tokens.length) return false
  const haystack = String(note.title ?? '').toLowerCase() + ' ' + (note.keywords ?? []).join(' ')
  return tokens.every((token) => haystack.includes(token))
}

/** One note entry as stored in the index. */
export function noteEntry({ token, title, notebookToken = '', notebookPath = '', type = 'docx', updatedAt = null, chars = 0 }) {
  return {
    id: String(token ?? ''),
    title: String(title ?? ''),
    notebookToken: String(notebookToken ?? ''),
    notebookPath: String(notebookPath ?? ''),
    type: String(type ?? 'docx'),
    updatedAt: updatedAt ?? null,
    chars: Number(chars) || 0,
    keywords: keywordsOf(title),
  }
}

/** Folder rows for the index: `{ token, name, path, parentToken }`. */
export function notebookEntry({ token, name, parentToken = '', parentPath = '' }) {
  const label = String(name ?? '').trim() || String(token ?? '')
  return {
    token: String(token ?? ''),
    name: label,
    parentToken: String(parentToken ?? ''),
    path: parentPath ? `${parentPath} / ${label}` : label,
  }
}

// 两份伴随文档（INDEX.md / RULES.md）按参考工作区的「索引约定」写成，见 index-docs.js。
export { renderIndexDoc, renderRulesDoc } from './index-docs.js'
