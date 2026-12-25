/**
 * Page counting from the PDF itself (`src/pdf-pages.js`).
 *
 * The LibreOffice Kit CLI does not report a page count, so the number has to be
 * read out of the file. It is deliberately a small reader, which means its two
 * behaviours are worth pinning: it prefers the page-tree `/Count`, falls back to
 * counting page objects, and returns `null` instead of inventing a number.
 *
 * Run: node --test test/pdf-pages.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { countPagesInBuffer, hasPdfSignature, readPdfInfo } from '../src/pdf-pages.js'

/** A PDF with a page tree stating `/Count n`. */
function pdfWithCount(count, pageObjects = count) {
  const pages = Array.from({ length: pageObjects }, (_, index) =>
    `${index + 2} 0 obj\n<< /Type /Page /Parent 1 0 R >>\nendobj\n`).join('')
  return Buffer.from(
    `%PDF-1.7\n1 0 obj\n<< /Type /Pages /Count ${count} /Kids [] >>\nendobj\n${pages}trailer\n<< >>\n%%EOF\n`,
    'latin1',
  )
}

test('签名判断：只有真正的 %PDF- 开头才算', () => {
  assert.equal(hasPdfSignature(Buffer.from('%PDF-1.7\n...', 'latin1')), true)
  assert.equal(hasPdfSignature(Buffer.from('<html>', 'latin1')), false)
  assert.equal(hasPdfSignature(Buffer.alloc(0)), false)
  assert.equal(hasPdfSignature(Buffer.from('%PD', 'latin1')), false, '太短不算')
})

test('优先用页树里的 /Count（这是权威总数）', () => {
  assert.equal(countPagesInBuffer(pdfWithCount(4)), 4)
  assert.equal(countPagesInBuffer(pdfWithCount(1)), 1)
  assert.equal(countPagesInBuffer(pdfWithCount(12)), 12)
})

test('没有 /Count 时退化成数页对象，且**不把 /Pages 当成页**', () => {
  const noCount = Buffer.from(
    '%PDF-1.7\n1 0 obj\n<< /Type /Pages /Kids [] >>\nendobj\n'
    + '2 0 obj\n<< /Type /Page /Parent 1 0 R >>\nendobj\n'
    + '3 0 obj\n<< /Type /Page /Parent 1 0 R >>\nendobj\n%%EOF\n',
    'latin1',
  )
  assert.equal(countPagesInBuffer(noCount), 2, '/Pages 不能被数进去')
})

test('数不出来就返回 null（不编一个数出来）', () => {
  assert.equal(countPagesInBuffer(Buffer.from('%PDF-1.7\nnothing here\n', 'latin1')), null)
  // 页树说 0 页也是"数不出来"
  assert.equal(countPagesInBuffer(pdfWithCount(0, 0)), null)
})

test('readPdfInfo：大小 / 签名 / 页数三样一起给', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'md-to-pdf-pages-'))
  try {
    const file = path.join(home, 'a.pdf')
    await writeFile(file, pdfWithCount(3))
    const info = await readPdfInfo(file)
    assert.equal(info.signature, true)
    assert.equal(info.pages, 3)
    assert.ok(info.bytes > 0)

    const fake = path.join(home, 'b.pdf')
    await writeFile(fake, 'not a pdf at all', 'utf8')
    const bad = await readPdfInfo(fake)
    assert.equal(bad.signature, false)
    assert.equal(bad.pages, null, '不是 PDF 就不该报页数')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
