/**
 * Daily/work notes on top of the plain Feishu docx API.
 *
 * The user's habit: write Markdown, never read it inside Feishu. Feishu's docx has no
 * Markdown support and no "replace the body" primitive, so the honest model is
 * **append-only text storage** with a stable document per period:
 *
 *   kind = 'work'  -> one document per month, titled `YYYY-MM 工作日志`
 *   kind = 'daily' -> one document per day,  titled `YYYY-MM-DD 日常`
 *
 * `<DSH_HOME>/feishu/notes.json` remembers `"<kind>:<period>" -> documentId`, so repeated
 * calls append to the same document instead of creating a new one per entry. When the
 * index misses (first run, or the file was deleted) it first **searches for the exact
 * title** and only creates when nothing matches — a lost index must not litter the space
 * with duplicates.
 *
 * Everything here is pure I/O plus the injected `api` facade; tests run it against fakes.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

const INDEX_FILE = 'notes.json'

export const NOTE_KINDS = Object.freeze(['work', 'daily'])

/** `YYYY-MM` for work, `YYYY-MM-DD` for daily — local time, not UTC. */
export function periodOf(kind, now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  if (kind === 'daily') {
    const d = String(now.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  return `${y}-${m}`
}

export function titleOf(kind, period) {
  return kind === 'daily' ? `${period} 日常` : `${period} 工作日志`
}

function indexPath(dshHome) {
  return path.join(dshHome, 'feishu', INDEX_FILE)
}

async function readIndex(dshHome) {
  try {
    const raw = JSON.parse(await readFile(indexPath(dshHome), 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

async function writeIndex(dshHome, index) {
  const file = indexPath(dshHome)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
}

/** One entry block: a local timestamp line plus the text the caller passed. */
export function entryText(text, now = new Date()) {
  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  return `【${hh}:${mm}】${text}`
}

/**
 * Append one entry to the right document, creating it on first use.
 *
 * @param {{ api: object, dshHome: string, kind?: string, text: string, now?: Date }} options
 * @returns {Promise<{documentId: string, title: string, period: string, created: boolean}>}
 */
export async function appendNote({ api, dshHome, kind = 'work', text, now = new Date() } = {}) {
  const theKind = NOTE_KINDS.includes(kind) ? kind : 'work'
  const content = typeof text === 'string' ? text.trim() : ''
  if (!content) throw Object.assign(new Error('笔记内容为空'), { code: 'text-required' })
  if (!api) throw Object.assign(new Error('appendNote 需要 api'), { code: 'api-required' })

  const period = periodOf(theKind, now)
  const title = titleOf(theKind, period)
  const key = `${theKind}:${period}`
  const index = await readIndex(dshHome)

  let documentId = typeof index[key] === 'string' ? index[key] : ''
  let created = false

  if (!documentId) {
    // Index miss: look for the exact title before creating, so a lost index cannot
    // duplicate the document.
    try {
      const found = await api.search({ q: title, count: 20 })
      const hit = (Array.isArray(found) ? found : []).find((item) => String(item?.title ?? '') === title)
      if (hit && hit.id) documentId = String(hit.id)
    } catch {
      documentId = ''
    }
  }

  if (!documentId) {
    const made = await api.createDoc({ title })
    documentId = String(made?.documentId ?? '')
    created = true
    if (!documentId) throw Object.assign(new Error('新建笔记文档没有返回 id'), { code: 'doc-id-missing' })
  }

  await api.appendText({ id: documentId, text: entryText(content, now) })
  index[key] = documentId
  await writeIndex(dshHome, index)
  return { documentId, title, period, created }
}
