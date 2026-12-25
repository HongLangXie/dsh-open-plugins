/**
 * Local backup of a note's body before it is overwritten.
 *
 * Appending rewrites the whole note (`method=push`), so "the network said OK but
 * the note came back mangled" has no undo in Youdao's web UI. The cheapest
 * insurance is a copy on this machine, written **before** the push:
 * `<DSH_HOME>/youdao/backups/<noteId>-<timestamp>.md`.
 *
 * The write is atomic (tmp + rename) so an interrupted append cannot leave a
 * half file that looks like a usable backup.
 */
import { mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { backupsDir } from './settings.js'

/**
 * Local timestamp, sortable and filename-safe: `20261021-104500-123`.
 * @param {Date} date
 */
export function stampOf(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  return [
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`,
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
    pad(date.getMilliseconds(), 3),
  ].join('-')
}

/**
 * Write the pre-append copy.
 *
 * @param {object} input
 * @param {string} input.dshHome
 * @param {string} input.noteId
 * @param {string} input.text body as it was before the append
 * @param {number} [input.now]
 * @returns {Promise<{ path: string, chars: number }>} the absolute backup path
 */
export async function writeBackup(input) {
  const { dshHome, noteId, text, now = Date.now() } = input ?? {}
  if (!dshHome) throw new Error('youdao: 缺少 DSH_HOME，无法写备份')
  const dir = backupsDir(dshHome)
  await mkdir(dir, { recursive: true })
  // The id comes from the API, but a filename must not trust it blindly.
  const safeId = String(noteId ?? 'note').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'note'
  const file = path.join(dir, `${safeId}-${stampOf(new Date(now))}.md`)
  const body = typeof text === 'string' ? text : String(text ?? '')
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, body, 'utf8')
  await rename(tmp, file)
  return { path: file, chars: body.length }
}
