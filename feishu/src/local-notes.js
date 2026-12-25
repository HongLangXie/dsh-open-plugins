/**
 * Local mirror of the notes.
 *
 * The point of a *local* index is reading without the cloud: every note is written to
 * `<DSH_HOME>/feishu/notes/<box>/<category>/<title>.md`, and the HTML viewer embeds the same text
 * so a click shows the content in place instead of jumping to Feishu.
 *
 * Files are the authority for reading only — edits belong in Feishu (the panel or the tools),
 * because Feishu is the source of truth.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Filesystem-safe name: Windows forbids \ / : * ? " < > |, and trailing dots/spaces are trouble. */
export function safeName(value, fallback = '未命名') {
  const cleaned = String(value ?? '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim()
  const clipped = cleaned.length > 80 ? cleaned.slice(0, 80).trim() : cleaned
  return clipped || fallback
}

export function notesDir(dshHome) {
  return path.join(dshHome, 'feishu', 'notes')
}

/** Relative path used by the HTML viewer, always with forward slashes. */
export function relativeNotePath(segments, title) {
  const parts = (Array.isArray(segments) ? segments : []).map((part) => safeName(part))
  return [...parts, `${safeName(title)}.md`].join('/')
}

/**
 * Write every note of a plan to disk.
 *
 * @returns {Promise<{ written: number, skipped: number, dir: string, bytes: number }>}
 */
export async function exportPlanNotes({ dshHome, plan }) {
  const root = notesDir(dshHome)
  let written = 0
  let skipped = 0
  let bytes = 0
  for (const note of plan?.notes ?? []) {
    const segments = Array.isArray(note.boxPath) ? note.boxPath : String(note.boxPath ?? '').split(' / ')
    const body = String(note.body ?? '')
    if (!body.trim()) { skipped += 1; continue }
    const file = path.join(root, ...segments.map((part) => safeName(part)).concat(`${safeName(note.title)}.md`))
    await mkdir(path.dirname(file), { recursive: true })
    // 顶部留一行来源，正文原样保存，方便任何编辑器直接读
    const content = `<!-- 来源：飞书笔记 / ${segments.join(' / ')} · 只读副本，修改请在飞书里做 -->\n\n${body}\n`
    await writeFile(file, content, 'utf8')
    written += 1
    bytes += Buffer.byteLength(content)
  }
  return { written, skipped, dir: root, bytes }
}

/** `{ '技术 / 嵌入式MCU / DMA笔记': '正文' }` for the embedded viewer. */
export function bodiesByPath(plan) {
  const map = new Map()
  for (const note of plan?.notes ?? []) {
    const segments = Array.isArray(note.boxPath) ? note.boxPath : String(note.boxPath ?? '').split(' / ')
    const key = [...segments, note.title].join(' / ')
    map.set(key, String(note.body ?? ''))
  }
  return map
}
