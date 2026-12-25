/**
 * Body retrieval for local read-only mode.
 *
 * Two sources, one rule: **when the note is a local file (`domain=1` with an
 * `entryPath`), the file on disk is authoritative**. The database copy is an
 * index-time snapshot and is often shorter (68 of 228 such notes on the machine
 * this was measured against); the file is what the editor actually saves.
 *
 * The body is plain UTF-8 Markdown/text - no compression, no base64, no
 * encryption (measured: every readable body decoded as UTF-8). Truncation is by
 * **character** (code point), because 20,000 code units and 20,000 characters
 * differ as soon as emoji appear.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_LOCAL_MAX_CHARS = 20_000
export const MIN_LOCAL_MAX_CHARS = 1
export const MAX_LOCAL_MAX_CHARS = 200_000

/** Clamp a tool's `maxChars`; a missing/NaN value falls back to the default. */
export function clampLocalMaxChars(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_LOCAL_MAX_CHARS
  const chars = Number(value)
  if (!Number.isFinite(chars) || chars < MIN_LOCAL_MAX_CHARS) return DEFAULT_LOCAL_MAX_CHARS
  return Math.min(MAX_LOCAL_MAX_CHARS, Math.round(chars))
}

/**
 * Markdown or plain text? The client stores both in the same column and no flag
 * distinguishes them, so this is a reading aid, not a promise: a body that
 * looks like Markdown is reported as Markdown, everything else as plain.
 */
export function detectBodyFormat(text) {
  const body = typeof text === 'string' ? text : ''
  if (!body) return 'plain'
  const block = /(^|\n)\s{0,3}(#{1,6}\s|>\s|[-*+]\s|\d{1,9}[.)]\s|```|~~~)/.test(body)
  const inline = /!?\[[^\]]*\]\([^)]+\)|\*\*[^*\n]+\*\*|`[^`\n]+`/.test(body)
  return block || inline ? 'markdown' : 'plain'
}

/** Code points, not UTF-16 units. */
export function characterCount(text) {
  return typeof text === 'string' ? Array.from(text).length : 0
}

function truncateToCharacters(text, limit) {
  if (text.length <= limit) return text
  let count = 0
  let end = 0
  for (const char of text) {
    count += 1
    end += char.length
    if (count >= limit) break
  }
  return text.slice(0, end)
}

/**
 * Read a `domain=1` note's file. Returns `null` for anything that should fall
 * back to the database - relative paths (we refuse to guess a base directory),
 * missing files, directories, permission errors - so a stale `entryPath` never
 * turns into a failed read when the db still has a usable copy.
 * @param {unknown} entryPath
 * @returns {Promise<string|null>}
 */
export async function readEntryFile(entryPath) {
  const file = typeof entryPath === 'string' ? entryPath.trim() : ''
  if (!file || !path.isAbsolute(file)) return null
  try {
    const text = await readFile(file, 'utf8')
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  } catch {
    return null
  }
}

/**
 * Build the `youdao_local_read` body fields.
 * @param {string|null|undefined} raw body text, already chosen by source
 * @param {{ source?: 'entryPath'|'db', maxChars?: unknown }} [options]
 */
export function composeLocalBody(raw, options = {}) {
  const text = typeof raw === 'string' ? raw : ''
  const limit = clampLocalMaxChars(options.maxChars)
  const totalChars = characterCount(text)
  const truncated = totalChars > limit
  const bodyText = truncated ? truncateToCharacters(text, limit) : text
  return {
    bodyText,
    bodyFormat: detectBodyFormat(bodyText),
    source: options.source === 'entryPath' ? 'entryPath' : 'db',
    truncated,
    totalChars,
  }
}
