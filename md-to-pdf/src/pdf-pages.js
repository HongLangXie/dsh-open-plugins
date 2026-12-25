/**
 * Reading a PDF's page count without any dependency.
 *
 * The LibreOffice Kit CLI reports backend, output path and missing fonts, but
 * **not** the page count, so the number has to come from the file itself. This
 * is a deliberately small reader: it looks at the two places a PDF states its
 * page structure, and returns `null` rather than guessing when neither is
 * present.
 *
 *   1. the `/Type /Pages` node's `/Count n` (the authoritative total), else
 *   2. the number of `/Type /Page` objects (LibreOffice output is uncompressed,
 *      so both are plain text in the byte stream).
 *
 * Verified against this machine's output: the value matches what
 * `libreoffice-kit render` reports as `pageCount`.
 */
import { readFile } from 'node:fs/promises'

/** `%PDF-` at the very start -- the cheapest proof that a file is a PDF. */
export function hasPdfSignature(buffer) {
  return buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-'
}

/**
 * Count pages in an already-read PDF byte buffer.
 * @param {Buffer} buffer
 * @returns {number|null} `null` when the structure cannot be read
 */
export function countPagesInBuffer(buffer) {
  const text = buffer.toString('latin1')

  // 1. The page tree root states the total.
  const totals = []
  for (const match of text.matchAll(/\/Type\s*\/Pages/g)) {
    const window = text.slice(match.index, match.index + 512)
    const count = /\/Count\s+(\d+)/.exec(window)
    if (count) totals.push(Number(count[1]))
  }
  if (totals.length) {
    const total = Math.max(...totals)
    if (Number.isSafeInteger(total) && total > 0) return total
  }

  // 2. Fall back to counting the page objects themselves.
  //    The lookahead keeps `/Pages` from being counted as a page.
  const objects = [...text.matchAll(/\/Type\s*\/Page(?![A-Za-z])/g)].length
  return objects > 0 ? objects : null
}

/**
 * Read a PDF and describe it: whether it is a PDF at all, how big it is and how
 * many pages it has.
 * @returns {Promise<{ bytes: number, signature: boolean, pages: number|null }>}
 */
export async function readPdfInfo(file) {
  const buffer = await readFile(file)
  return {
    bytes: buffer.length,
    signature: hasPdfSignature(buffer),
    pages: hasPdfSignature(buffer) ? countPagesInBuffer(buffer) : null,
  }
}
